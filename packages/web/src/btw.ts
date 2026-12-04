// Side chat (/btw): a floating window (draggable, resizable, minimizable) opened from a pane where the user asks side questions on a throwaway read-only backend.
// Its events are live-only; nothing here touches the pane's transcript, busy state or context meter.

import type { BtwEvent, Role } from "@zolbooo/ouroboros-protocol";
import s from "./btw.module.css";
import { flash, send } from "./connection.ts";
import { el, icon, spinner, ui } from "./dom.ts";
import { renderRich } from "./markdown.ts";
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
	/** The answer being streamed into, and its text so far. */
	answer?: { node: HTMLElement; text: string };
	busy: boolean;
}

const MINUS = { d: "M3.5 8h9" };

/** Keeps the window's title bar on screen. */
function clamp(root: HTMLElement) {
	const r = root.getBoundingClientRect();
	const x = Math.min(Math.max(r.left, 8 - r.width + 120), innerWidth - 120);
	const y = Math.min(Math.max(r.top, 8), innerHeight - 44);
	root.style.left = `${x}px`;
	root.style.top = `${y}px`;
}

function makeDraggable(root: HTMLElement, handle: HTMLElement) {
	let dx = 0;
	let dy = 0;
	handle.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0 || (ev.target as HTMLElement).closest("button")) return;
		ev.preventDefault();
		const r = root.getBoundingClientRect();
		dx = ev.clientX - r.left;
		dy = ev.clientY - r.top;
		handle.setPointerCapture(ev.pointerId);
		root.classList.add(s.dragging);
	});
	handle.addEventListener("pointermove", (e) => {
		if (!handle.hasPointerCapture(e.pointerId)) return;
		root.style.left = `${e.clientX - dx}px`;
		root.style.top = `${e.clientY - dy}px`;
		clamp(root);
	});
	handle.addEventListener("lostpointercapture", () => root.classList.remove(s.dragging));
}

function toggleMinimized(d: Drawer, force?: boolean) {
	if (d.root.classList.toggle(s.minimized, force)) return;
	d.root.classList.remove(s.unread);
	d.input.focus();
}

const drawers: Partial<Record<Role, Drawer>> = {};
addEventListener("resize", () => {
	for (const d of Object.values(drawers)) if (d) clamp(d.root);
});

function open(role: Role, host: BtwHost): Drawer {
	const existing = drawers[role];
	if (existing) return existing;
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
	hide.title = "Hide";
	hide.setAttribute("aria-label", "Hide side chat");
	hide.append(icon(MINUS));
	hide.addEventListener("click", () => toggleMinimized(d));
	head.title = "Drag to move";
	head.addEventListener("dblclick", (ev) => {
		if (!(ev.target as HTMLElement).closest("button")) toggleMinimized(d);
	});
	head.append(el("h3", s.title, "By the way"), el("span", s.note, "Not part of the main conversation; discarded on close"), hide, close);
	const log = el("div", s.log);
	log.setAttribute("role", "log");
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
	form.append(input, submit);
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const text = input.value.trim();
		if (!text || d.busy) return;
		input.value = "";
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
	root.append(head, log, working, form);
	// Float over the pane's log, near its top-right corner, until the user moves it.
	const anchor = host.log.getBoundingClientRect();
	const width = Math.min(448, Math.max(280, anchor.width * 0.42));
	root.style.width = `${width}px`;
	root.style.height = `${Math.min(560, Math.max(260, anchor.height - 16))}px`;
	root.style.left = `${Math.max(8, anchor.right - width - 12)}px`;
	root.style.top = `${Math.max(8, anchor.top + 8)}px`;
	document.body.append(root);
	clamp(root);
	makeDraggable(root, head);
	const d: Drawer = { host, root, log, working, input, busy: false };
	drawers[role] = d;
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
	d.host.input.focus();
}

function append(d: Drawer, node: HTMLElement) {
	const stick = d.log.scrollHeight - d.log.scrollTop - d.log.clientHeight < 40;
	d.log.append(node);
	if (stick) d.log.scrollTop = d.log.scrollHeight;
}

export function renderBtw(e: BtwEvent, host: BtwHost) {
	if (e.kind === "closed") {
		const d = drawers[e.role];
		if (d) {
			d.root.remove();
			delete drawers[e.role];
		}
		return;
	}
	const d = open(e.role, host);
	if (d.root.classList.contains(s.minimized)) d.root.classList.add(s.unread);
	switch (e.kind) {
		case "user":
			d.answer = undefined;
			append(d, el("div", `${t.user} ${s.user}`, e.text));
			d.busy = true;
			d.working.hidden = false;
			break;
		case "agent":
			if (e.event.type !== "text" || e.event.parentId) break;
			if (!d.answer) {
				d.answer = { node: el("div", t.text), text: "" };
				append(d, d.answer.node);
			}
			d.answer.text += e.event.text;
			renderRich(d.answer.node, d.answer.text);
			if (d.log.scrollHeight - d.log.scrollTop - d.log.clientHeight < 120) d.log.scrollTop = d.log.scrollHeight;
			break;
		case "end":
			d.busy = false;
			d.working.hidden = true;
			d.answer = undefined;
			if (e.error) append(d, el("div", t.error, e.error));
			else if (e.stopReason !== "end_turn") append(d, el("div", t.error, `Stopped: ${e.stopReason}`));
			break;
	}
}
