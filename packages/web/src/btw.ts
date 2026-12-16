// Side chat (/btw): a floating window (draggable, resizable, minimizable) opened from a pane where the user asks side questions on a throwaway read-only backend.
// The server keeps each chat's events and replays them on connect; nothing here touches the pane's transcript, busy state or context meter.

import { markSuggestion, send, storageKey, suggestionStatus } from "@get-ouroboros/ouroboros-client";
import type { BtwEvent, Role } from "@get-ouroboros/ouroboros-protocol";
import s from "./btw.module.css";
import { GRAB, type Rect, clampPos, foldTarget, rectPx } from "./btwRect.ts";
import { flash } from "./flash.ts";
import { autoFocus, el, icon, spinner, ui } from "./dom.ts";
import { streamText } from "./stream.ts";
import { suggestionCard } from "./suggestion.ts";
import t from "./transcript.module.css";

/** What the side chat needs from its pane: an element to open near and one to refocus on close. */
export interface BtwHost {
	log: HTMLElement;
	input: HTMLElement;
}

interface Drawer {
	host: BtwHost;
	root: HTMLElement;
	log: HTMLElement;
	working: HTMLElement;
	input: HTMLTextAreaElement;
	/** The block being streamed into (a thinking trace or the answer); stream.ts reveals its text. */
	block?: { kind: "text" | "thinking" | "narration"; node: HTMLElement };
	/** Whether the log follows new output: false once the user scrolls up from the bottom. */
	stick: boolean;
	/** Watches the log and each entry, re-pinning the log to its bottom as they grow while stick is set. */
	grown: ResizeObserver;
	busy: boolean;
	head: HTMLElement;
	hide: HTMLButtonElement;
	/** Whether the window is (or is animating toward being) collapsed to its title bar. */
	minimized: boolean;
	/** The full size to return to when expanding. */
	restore?: { width: number; height: number };
	/** The running collapse/expand animation. */
	anim?: Animation;
	/** The session the window belongs to (the page's session when it opened). */
	sid: string;
	/** Suggestion cards shown so far, to tell them apart when remembering what the user did with each. */
	suggestions: number;
}

const MINUS = { d: "M3.5 8h9" };
const EXPAND = { d: "M3.5 3.5h9v9h-9z" };
/** Duration and curve of the collapse/expand animation (the curve is --ease). */
const MIN_ANIM = { duration: 220, easing: "cubic-bezier(0.16, 1, 0.3, 1)" };
/** The window's last size and position, shared by every pane's side chat. */
const RECT_KEY = storageKey("ouroboros.btwRect");

function loadRect(): Rect | undefined {
	try {
		const v = JSON.parse(localStorage.getItem(RECT_KEY) ?? "null");
		if (v && ["left", "top", "width", "height"].every((k) => Number.isFinite(v[k]))) return v;
	} catch {
		// Unreadable: fall back to the default placement.
	}
	return undefined;
}

/** The window's layout box, read from its styles rather than getBoundingClientRect so the open animation's translateY doesn't leak in. */
function box(root: HTMLElement): Rect {
	return { left: Number.parseFloat(root.style.left) || 0, top: Number.parseFloat(root.style.top) || 0, width: root.offsetWidth, height: root.offsetHeight };
}

/** Remembers the window's size and position; skipped while minimized or closed. */
function saveRect(root: HTMLElement) {
	if (!root.isConnected || root.classList.contains(s.minimized)) return;
	const r = box(root);
	try {
		localStorage.setItem(RECT_KEY, JSON.stringify({ ...r, left: Math.round(r.left), top: Math.round(r.top) }));
	} catch {
		// Storage full or unavailable: the placement just isn't remembered.
	}
}

function viewport() {
	return { width: innerWidth, height: innerHeight };
}

/** Keeps the window's title bar on screen. */
function clamp(root: HTMLElement) {
	const { left: x, top: y } = clampPos(box(root), viewport());
	root.style.left = `${x}px`;
	root.style.top = `${y}px`;
}

/** `onStart` runs as a drag begins (on the first move, so a bare click or double-click doesn't trigger it). */
function makeDraggable(root: HTMLElement, handle: HTMLElement, onStart: () => void) {
	let dx = 0;
	let dy = 0;
	/** Whether the pointer moved since pointerdown: a bare click (or the first of a double-click) saves nothing. */
	let moved = false;
	handle.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0 || (ev.target as HTMLElement).closest("button")) return;
		ev.preventDefault();
		const r = box(root);
		dx = ev.clientX - r.left;
		dy = ev.clientY - r.top;
		moved = false;
		handle.setPointerCapture(ev.pointerId);
		root.classList.add(s.dragging);
	});
	handle.addEventListener("pointermove", (e) => {
		if (!handle.hasPointerCapture(e.pointerId)) return;
		if (!moved) onStart();
		moved = true;
		root.style.left = `${e.clientX - dx}px`;
		root.style.top = `${e.clientY - dy}px`;
		clamp(root);
	});
	handle.addEventListener("lostpointercapture", () => {
		root.classList.remove(s.dragging);
		if (moved) saveRect(root);
	});
}

/** Drag the bottom-left corner to resize, keeping the right edge in place. */
function makeResizable(root: HTMLElement, grip: HTMLElement) {
	let drag: { id: number; right: number; w0: number; h0: number; x0: number; y0: number; minW: number; minH: number; maxW: number; maxH: number; moved?: boolean } | undefined;
	grip.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0 || drag) return;
		ev.preventDefault();
		const b = box(root);
		const r = { ...b, right: b.left + b.width };
		const css = getComputedStyle(root);
		drag = {
			id: ev.pointerId,
			right: r.right,
			w0: r.width,
			h0: r.height,
			x0: ev.clientX,
			y0: ev.clientY,
			// Shrinking moves the left edge right: stop where clamp() would, so the title bar stays reachable.
			minW: Math.max(Number.parseFloat(css.minWidth) || 0, r.right - (innerWidth - GRAB)),
			minH: Number.parseFloat(css.minHeight) || 0,
			// Grow to 8px from the viewport's edges, without pulling in an edge that is already closer.
			maxW: Math.min(innerWidth - 16, Math.max(r.width, r.right - 8)),
			maxH: Math.min(innerHeight - 16, Math.max(r.height, innerHeight - 8 - r.top)),
		};
		grip.setPointerCapture(ev.pointerId);
		root.classList.add(s.resizing);
	});
	grip.addEventListener("pointermove", (e) => {
		if (e.pointerId !== drag?.id) return;
		drag.moved = true;
		const w = Math.max(drag.minW, Math.min(drag.maxW, drag.w0 + drag.x0 - e.clientX));
		const h = Math.max(drag.minH, Math.min(drag.maxH, drag.h0 + e.clientY - drag.y0));
		root.style.width = `${w}px`;
		root.style.height = `${h}px`;
		root.style.left = `${drag.right - w}px`;
	});
	grip.addEventListener("lostpointercapture", (e) => {
		if (e.pointerId !== drag?.id) return;
		const { moved } = drag;
		drag = undefined;
		root.classList.remove(s.resizing);
		if (moved) saveRect(root);
	});
}

/** Syncs the hide button with the window's state: a minus to collapse, a square to expand. */
function syncHide(d: Drawer) {
	d.hide.title = d.minimized ? "Show" : "Hide";
	d.hide.setAttribute("aria-label", d.minimized ? "Show side chat" : "Hide side chat");
	d.hide.replaceChildren(icon(d.minimized ? EXPAND : MINUS));
}

/** Collapses the window to its title bar or expands it back, animating the size and keeping its right edge (and so the buttons) in place. */
function toggleMinimized(d: Drawer, force?: boolean, instant = false) {
	const minimized = force ?? !d.minimized;
	if (minimized === d.minimized) return;
	const root = d.root;
	// Read the on-screen box before cancelling any running animation, so an interrupted toggle starts where it visibly is.
	const css = getComputedStyle(root);
	const from: Rect = { left: Number.parseFloat(css.left) || 0, top: Number.parseFloat(css.top) || 0, width: Number.parseFloat(css.width) || 0, height: Number.parseFloat(css.height) || 0 };
	d.anim?.cancel();
	d.minimized = minimized;
	syncHide(d);
	if (minimized) {
		// The inline size is the full (or target) size even mid-expand.
		d.restore = { width: Number.parseFloat(root.style.width) || from.width, height: Number.parseFloat(root.style.height) || from.height };
		root.classList.add(s.minimized);
	} else root.classList.remove(s.collapsed, s.unread);
	const to = foldTarget(from, minimized, { restore: d.restore, barHeight: d.head.clientHeight + (root.offsetHeight - root.clientHeight), viewport: viewport() });
	Object.assign(root.style, rectPx(to));
	// preventScroll: the drawer clips its overflow, so scrolling the input into view would push the title bar out of it.
	if (!minimized) autoFocus(d.input, { preventScroll: true });
	const finish = () => {
		d.anim = undefined;
		if (minimized) {
			root.classList.add(s.collapsed);
			root.style.height = "";
		} else {
			root.classList.remove(s.minimized);
			saveRect(root);
		}
	};
	if (instant || matchMedia("(prefers-reduced-motion: reduce)").matches) return finish();
	const anim = root.animate([rectPx(from), rectPx(to)], MIN_ANIM);
	d.anim = anim;
	anim.finished.then(
		() => {
			if (d.anim === anim) finish();
		},
		() => {
			// Cancelled by a newer toggle, which finishes the job.
		},
	);
}

const drawers: Partial<Record<Role, Drawer>> = {};
/** Windows that were minimized when the page left their session (`session\0role`), so they come back minimized. */
const minimizedFor = new Set<string>();
/** The session the page shows, as the server resolved it (the URL may name none); set when its history arrives. */
let currentSid = "";
const memoKey = (sid: string, role: Role) => `${sid}\0${role}`;
addEventListener("resize", () => {
	for (const d of Object.values(drawers)) if (d) clamp(d.root);
});

function open(role: Role, host: BtwHost): Drawer {
	const existing = drawers[role];
	if (existing) return existing;
	const sid = currentSid;
	const root = el("aside", s.drawer);
	root.setAttribute("role", "dialog");
	root.setAttribute("aria-label", "Side question");
	const head = el("div", s.head);
	const close = el("button", `${ui.ghost} ${ui.round}`);
	close.type = "button";
	close.title = "Close (Esc)";
	close.setAttribute("aria-label", "Close side chat");
	close.append(icon("cross"));
	close.addEventListener("click", () => closeBtw(role));
	const hide = el("button", `${ui.ghost} ${ui.round}`);
	hide.type = "button";
	hide.addEventListener("click", () => toggleMinimized(d));
	head.title = "Drag to move";
	head.addEventListener("dblclick", (ev) => {
		if (!(ev.target as HTMLElement).closest("button")) toggleMinimized(d);
	});
	head.append(el("h3", s.title, "By the way"), el("span", s.note, "Not part of the main conversation; discarded on close"), hide, close);
	const log = el("div", s.log);
	log.setAttribute("role", "log");
	// Follow growth while pinned to the bottom: streamed text revealing, entries arriving, the window resizing or expanding.
	let lastTop = 0;
	const follow = () => {
		if (!d.stick || d.minimized || !log.clientHeight) return;
		log.scrollTop = log.scrollHeight;
		lastTop = log.scrollTop;
	};
	/** Sending jumps to the latest message and follows new output again, as in the main chat. */
	const pin = () => {
		d.stick = true;
		follow();
	};
	const grown = new ResizeObserver(follow);
	grown.observe(log);
	log.addEventListener("scroll", () => {
		// The log's size changes on its own as the window collapses or resizes, so a scroll event that finds it
		// away from the bottom unpins it only if the user actually scrolled up.
		if (d.minimized || !log.clientHeight) return;
		if (log.scrollHeight - log.scrollTop - log.clientHeight < 40) d.stick = true;
		else if (log.scrollTop < lastTop) d.stick = false;
		lastTop = log.scrollTop;
	});
	const working = el("div", s.working);
	working.setAttribute("role", "status");
	working.append(spinner(), el("span", null, "Thinking"));
	working.hidden = true;
	const form = el("form", s.form);
	const input = el("textarea");
	input.rows = 1;
	input.placeholder = "Ask a follow-up…";
	input.setAttribute("aria-label", "Follow-up question");
	const submit = el("button", `${ui.round} ${ui.primary}`);
	submit.type = "submit";
	submit.setAttribute("aria-label", "Send");
	submit.append(icon("send"));
	// Shown instead of Send while an answer streams: stops it, keeping the chat open.
	const stop = el("button", `${s.stop} ${ui.round} ${ui.primary}`);
	stop.type = "button";
	stop.title = "Stop";
	stop.setAttribute("aria-label", "Stop");
	stop.append(icon("stop"));
	stop.addEventListener("click", () => send({ type: "btwStop", role }));
	form.append(input, submit, stop);
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const text = input.value.trim();
		if (!text || d.busy) return;
		input.value = "";
		pin();
		send({ type: "btw", role, text });
	});
	input.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.isComposing) {
			ev.preventDefault();
			form.requestSubmit();
		}
	});
	root.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape" || ev.defaultPrevented) return;
		ev.preventDefault();
		closeBtw(role);
	});
	const grip = el("div", s.grip);
	grip.title = "Drag to resize";
	grip.setAttribute("aria-hidden", "true");
	root.append(head, log, working, form, grip);
	// Reopen where the user last left it; otherwise float over the pane's log, near its top-right corner.
	const saved = loadRect();
	if (saved) Object.assign(root.style, rectPx(saved));
	else {
		const anchor = host.log.getBoundingClientRect();
		const width = Math.min(448, Math.max(280, anchor.width * 0.42));
		const height = Math.min(560, Math.max(260, anchor.height - 16));
		Object.assign(root.style, rectPx({ left: Math.max(8, anchor.right - width - 12), top: Math.max(8, anchor.top + 8), width, height }));
	}
	document.body.append(root);
	clamp(root);
	// Dragging mid-animation would move a box the animation hides: jump to its end first.
	makeDraggable(root, head, () => d.anim?.finish());
	makeResizable(root, grip);
	// Catches the native bottom-right resize, which fires no pointer events; debounced so a drag saves once it settles.
	// The first notification only reports the size on mount, which the user didn't choose.
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let mounted = false;
	new ResizeObserver(() => {
		if (!mounted) {
			mounted = true;
			return;
		}
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => saveRect(root), 250);
	}).observe(root);
	const d: Drawer = { host, root, log, working, input, busy: false, stick: true, grown, head, hide, minimized: false, sid, suggestions: 0 };
	syncHide(d);
	drawers[role] = d;
	if (minimizedFor.delete(memoKey(sid, role))) toggleMinimized(d, true, true);
	return d;
}

/** Opens the role's side chat and asks `text` there. */
export function askBtw(role: Role, text: string, host: BtwHost) {
	if (!text) return flash("Type a question after /btw.");
	const d = open(role, host);
	toggleMinimized(d, false);
	if (d.busy) return flash("The side chat is still answering.");
	send({ type: "btw", role, text });
}

/** Closes the side chat and asks the server to discard its backend. */
export function closeBtw(role: Role) {
	const d = drawers[role];
	if (!d) return;
	d.root.remove();
	delete drawers[role];
	send({ type: "btwClose", role });
	autoFocus(d.host.input);
}

/** Adds an entry to the log, fading it in (the class comes off afterwards so moving it never replays the animation);
 * not in a hidden tab, where the fade would wait and play on return. */
function append(d: Drawer, node: HTMLElement, replay: boolean) {
	if (!document.hidden && !replay) {
		node.classList.add(t.enter);
		node.addEventListener("animationend", () => node.classList.remove(t.enter), { once: true });
	}
	d.log.append(node);
	// Its first notification (now that it has a size) pins the log if it should follow.
	d.grown.observe(node);
}

/** Finishes the block being streamed into; a thinking trace stops animating. */
function endBlock(d: Drawer) {
	if (d.block?.kind === "thinking") delete d.block.node.parentElement?.dataset.live;
	d.block = undefined;
}

/** Drops every side-chat window without telling the server: the page now shows another session, whose socket they must not talk to.
 * The server keeps the chats and replays them when the page shows that session again; minimized windows are remembered to come back minimized. */
export function detachBtw() {
	for (const [role, d] of Object.entries(drawers)) {
		if (!d) continue;
		if (d.minimized) minimizedFor.add(memoKey(d.sid, role as Role));
		else minimizedFor.delete(memoKey(d.sid, role as Role));
		d.root.remove();
	}
	for (const r of Object.keys(drawers) as Role[]) delete drawers[r];
}

/** Rebuilds the session's open side chats from the history the server sent on connect (roles without a pane are skipped),
 * then forgets the minimized memory of every window not among them: a chat that isn't open any more must not leave a later one minimized. */
export function restoreBtw(sid: string, events: BtwEvent[], hostFor: (role: Role) => BtwHost | undefined) {
	currentSid = sid;
	for (const e of events) {
		const host = hostFor(e.role);
		if (host) renderBtw(e, host, true);
	}
	for (const k of minimizedFor) if (k.startsWith(`${sid}\0`)) minimizedFor.delete(k);
}

/** `replay` marks history the server sends on connect: shown at once, with no fade-in, word reveal or unread mark. */
export function renderBtw(e: BtwEvent, host: BtwHost, replay = false) {
	if (e.kind === "closed") {
		const d = drawers[e.role];
		if (d) {
			d.root.remove();
			delete drawers[e.role];
		}
		return;
	}
	const d = open(e.role, host);
	if (d.minimized && !replay) d.root.classList.add(s.unread);
	switch (e.kind) {
		case "user":
			endBlock(d);
			append(d, el("div", `${t.user} ${s.user}`, e.text), replay);
			d.busy = true;
			d.root.classList.add(s.busy);
			d.working.hidden = false;
			break;
		case "agent": {
			const a = e.event;
			if ("parentId" in a && a.parentId) break;
			// Anything else top-level (a tool call, say) ends a thinking trace, so the next one starts its own block.
			// An answer carries on across tool calls.
			if (a.type !== "thinking" && a.type !== "context" && d.block?.kind === "thinking") endBlock(d);
			if (a.type === "suggestion") {
				endBlock(d);
				// Remembered like the main pane's cards: dismissed stays gone, started stays marked, across replays.
				const ref = { role: `btw:${e.role}`, turn: d.suggestions++, prompt: a.prompt };
				const status = suggestionStatus(d.sid, ref);
				if (status === "dismissed") break;
				append(d, suggestionCard(a, { onDismiss: () => markSuggestion(d.sid, ref, "dismissed"), onAccept: () => markSuggestion(d.sid, ref, "accepted"), accepted: status === "accepted" }), replay);
				break;
			}
			if ((a.type !== "text" && a.type !== "thinking" && a.type !== "narration") || !a.text) break;
			// Each narration event is a block of its own.
			if (d.block?.kind !== a.type || a.type === "narration") {
				// A whitespace-only delta doesn't open a block, which would show empty.
				if (!a.text.trim()) break;
				endBlock(d);
				if (a.type === "thinking") {
					// Styled like the main pane's thinking trace: always expanded, its rule breathing while it streams.
					const trace = el("div", t.thinking);
					trace.dataset.live = "";
					d.block = { kind: a.type, node: trace.appendChild(el("div", t.body)) };
					append(d, trace, replay);
				} else if (a.type === "narration") {
					d.block = { kind: a.type, node: el("div", t.narration) };
					append(d, d.block.node, replay);
				} else {
					d.block = { kind: a.type, node: el("div", t.text) };
					append(d, d.block.node, replay);
				}
			}
			// Revealed like the main pane's replies, the newest words fading in: a thinking trace as trimmed plain text, the answer as rendered markdown.
			streamText(d.block.node, a.text, replay, d.block.kind !== "text");
			break;
		}
		case "end":
			d.busy = false;
			d.root.classList.remove(s.busy);
			d.working.hidden = true;
			endBlock(d);
			if (e.error) append(d, el("div", t.error, e.error), replay);
			else if (e.stopReason === "cancelled") append(d, el("div", s.stopped, "Stopped"), replay);
			else if (e.stopReason !== "end_turn") append(d, el("div", t.error, `Stopped: ${e.stopReason}`), replay);
			break;
	}
}
