// Renders session events into each pane's transcript.

import type { SessionEvent } from "../../src/session.ts";
import { type AgentEvent, IMAGE_TYPES, type Role } from "../../src/types.ts";
import { send } from "./connection.ts";
import { cap, el, icon, money, ui } from "./dom.ts";
import { type AgentCard, type Pane, panes, type Subagent, type Turn } from "./panes.ts";
import { ROLES } from "./store.ts";
import { renderDetails } from "./toolDetails.ts";
import css from "./transcript.module.css";
import { renderRich } from "./markdown.ts";
import { onStreamFrame, streamText } from "./stream.ts";

const STOPPED: Record<string, string> = { "no-suggestions": "no more suggestions", "max-rounds": "round limit reached", cancelled: "stopped", error: "error" };

/** The tool event, with the optional detail fields backends may report. */
type ToolEvent = Extract<AgentEvent, { type: "tool" }>;
type UserEvent = Extract<SessionEvent, { type: "user" }>;

/** True while history is replayed: no reveal or entrance animations. */
let replaying = false;
export function setReplaying(on: boolean) {
	replaying = on;
}

/** Fade/slide a new transcript item in (once; moving it later must not replay the animation). */
function enter<T extends Element>(node: T): T {
	if (replaying) return node;
	node.classList.add(css.enter);
	node.addEventListener("animationend", () => node.classList.remove(css.enter), { once: true });
	return node;
}

let scrollQueued = false;
function touched() {
	if (scrollQueued) return;
	scrollQueued = true;
	requestAnimationFrame(() => {
		scrollQueued = false;
		for (const p of Object.values(panes)) {
			if (p.stick) p.log.scrollTop = p.log.scrollHeight;
			// An open subagent card follows its output like the pane log does.
			for (const t of p.turns.values()) if (t.agents?.selected && t.agents.stick) t.agents.body.scrollTop = t.agents.body.scrollHeight;
		}
	});
}

onStreamFrame(touched);

function append<T extends Element>(role: Role, node: T): T {
	panes[role].log.append(enter(node));
	touched();
	return node;
}
const appendAll = (role: Role | undefined, make: () => Element) => (role ? [role] : ROLES).forEach((r) => append(r, make()));

function turnBox(role: Role, turn: number): Turn {
	const p = panes[role];
	let t = p.turns.get(turn);
	if (!t) {
		t = { box: append(role, el("div", css.turn)), block: null, kind: null };
		p.turns.set(turn, t);
	}
	return t;
}

/** Thinking longer than this collapses behind a "Thinking" summary; shorter thinking shows inline. */
const THINKING_COLLAPSE_CHARS = 600;
const THINKING_COLLAPSE_LINES = 8;

function thinkingPreview(text: string): string {
	const s = text.replace(/\s+/g, " ").trim();
	return s.length > 90 ? `${s.slice(0, 89)}…` : s;
}

function streamInto(role: Role, turn: number, kind: "text" | "thinking", text: string) {
	const t = turnBox(role, turn);
	if (t.kind !== kind || !t.block) {
		if (kind === "thinking") {
			// Short thinking shows inline; it becomes a collapsed <details> once it grows long.
			const d = el("div", css.thinking);
			t.block = d.appendChild(el("div", css.body));
			t.box.append(enter(d));
		} else {
			t.block = t.box.appendChild(enter(el("div", css.text)));
		}
		t.kind = kind;
	}
	if (kind === "thinking") {
		const body = t.block;
		body.textContent += text;
		const wrap = body.parentElement!;
		const all = body.textContent ?? "";
		if (wrap.tagName === "DIV" && (all.length > THINKING_COLLAPSE_CHARS || all.split("\n").length > THINKING_COLLAPSE_LINES)) {
			const d = el("details", css.thinking);
			const summary = d.appendChild(el("summary"));
			summary.append(el("span", css.label, "Thinking"), el("span", css.preview));
			wrap.replaceWith(d);
			d.append(body);
		}
		const preview = body.parentElement!.querySelector<HTMLElement>(`:scope > summary .${css.preview}`);
		if (preview) preview.textContent = thinkingPreview(all);
	} else streamText(t.block, text, replaying);
	touched();
}

export interface ToolData {
	row: HTMLDetailsElement;
	input?: unknown;
	output?: string;
	failed: boolean;
	body: HTMLElement;
	/** Tool name, so the details can skip what the row already shows. */
	name: string;
	/** Container for subagent calls nested under this one. */
	children?: HTMLElement;
}

function renderToolBody(d: ToolData) {
	if (d.row.open) d.body.replaceChildren(...renderDetails(d.input, d.output, d.failed, d.name));
}

const isSubagentCall = (e: ToolEvent) => /^(Agent|Task)\b/.test(e.name);
const HANDBACK = "SubagentHandback";
/** Reports longer than this start collapsed. */
const HANDBACK_COLLAPSE_CHARS = 900;

/** A subagent's final report (Claude's SubagentHandback tool), shown as a card rather than a tool row. */
function handbackCard(role: Role, turn: number, e: ToolEvent) {
	const p = panes[role];
	const id = `handback-${role}-${e.id}`;
	let card = document.getElementById(id);
	if (!card) {
		const input = e.input && typeof e.input === "object" ? (e.input as Record<string, unknown>) : {};
		const message = typeof input.message === "string" ? input.message : typeof e.input === "string" ? e.input : "";
		const sub = e.parentId ? p.subagents.get(e.parentId) : undefined;
		const who = sub?.name ?? (e.parentId ? "Subagent" : cap(role));
		const d = el("details", css.handback);
		d.id = id;
		d.open = message.length <= HANDBACK_COLLAPSE_CHARS;
		const head = d.appendChild(el("summary"));
		head.append(el("span", css.mark), el("span", css.handbackTitle, "Report"), el("span", css.name, who));
		if (sub?.summary) head.append(el("span", css.summary, sub.summary));
		head.title = `Report from ${who}${e.parentId ? ` (${e.parentId})` : ""}`;
		const body = d.appendChild(el("div", `${css.text} ${css.handbackBody}`));
		renderRich(body, message || "(empty report)");
		card = d;
		if (sub) {
			sub.log.append(d);
			sub.block = null;
		} else {
			const t = turnBox(role, turn);
			t.box.append(enter(d));
			t.kind = "handback";
		}
	}
	setStatus(card, e.status === "started" ? "completed" : e.status);
	touched();
}

function toolRow(role: Role, turn: number, e: ToolEvent) {
	const p = panes[role];
	// Top-level subagent calls go to the turn's subagent card, not into the transcript.
	if (p.subagents.has(e.id) || (!e.parentId && isSubagentCall(e) && !p.tools.has(e.id))) return subagentCall(role, turn, e);
	if (e.name === HANDBACK) return handbackCard(role, turn, e);
	let d = p.tools.get(e.id);
	if (!d) {
		const row = el("details", css.tool);
		const summary = row.appendChild(el("summary"));
		summary.append(el("span", css.mark), el("span", css.name, e.name), el("span", css.summary, e.summary));
		summary.title = `${e.name} ${e.summary}`;
		const body = row.appendChild(el("div", css.toolBody));
		const nd: ToolData = (d = { row, failed: false, body, name: e.name });
		row.addEventListener("toggle", () => renderToolBody(nd));
		p.tools.set(e.id, d);
		const pd = e.parentId ? p.tools.get(e.parentId) : undefined;
		const sub = e.parentId ? p.subagents.get(e.parentId) : undefined;
		if (sub) {
			sub.log.append(row);
			sub.block = null;
		} else if (pd) {
			if (!pd.children) {
				pd.children = el("div", css.subtools);
				pd.row.after(pd.children);
			}
			pd.children.append(row);
		} else addTopLevel(turnBox(role, turn), e.name, row);
		touched();
	}
	const row = d.row;
	const sum = row.querySelector<HTMLElement>(`:scope > summary .${css.summary}`)!;
	if (e.summary && sum.textContent !== e.summary) {
		sum.textContent = e.summary;
		sum.parentElement!.title = `${e.name} ${e.summary}`;
	}
	if (e.input !== undefined) d.input = e.input;
	if (e.output !== undefined) d.output = e.output;
	d.failed = e.status === "failed";
	setStatus(row, e.status);
	renderToolBody(d);
	const group = row.closest<HTMLElement>(`.${css.toolGroup}`);
	if (group) syncGroup(group);
	const outer = row.closest<HTMLElement>(`.${css.toolSummary}`);
	if (outer) syncGroup(outer);
}

function agentCard(role: Role, turn: number): AgentCard {
	const t = turnBox(role, turn);
	if (t.agents) return t.agents;
	const root = el("section", css.agents);
	const head = root.appendChild(el("button", css.agentsHead));
	head.type = "button";
	head.title = "Show or hide subagents";
	head.setAttribute("aria-expanded", "true");
	head.append(el("span", css.agentsTitle, "Subagents"));
	const count = head.appendChild(el("span", null));
	head.append(el("span", css.agentsChevron));
	head.addEventListener("click", () => {
		const collapsed = root.classList.toggle(css.collapsed);
		head.setAttribute("aria-expanded", String(!collapsed));
	});
	const list = root.appendChild(el("ul", css.agentsList));
	const detail = root.appendChild(el("div", null));
	detail.hidden = true;
	const bar = detail.appendChild(el("div", css.agentsDetailBar));
	const back = bar.appendChild(el("button", `${ui.ghost} ${css.agentsBack}`, "\u2190 All subagents"));
	back.type = "button";
	const title = bar.appendChild(el("span", css.agentsDetailTitle));
	const body = detail.appendChild(el("div", css.agentsDetailBody));
	const card: AgentCard = { root, list, count, detail, title, body, stick: true };
	body.addEventListener("scroll", () => {
		card.stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
	});
	back.addEventListener("click", () => selectSubagent(card, undefined));
	// Pinned to the pane's top-right corner; a newer turn's card replaces the previous one.
	panes[role].dock.replaceChildren(enter(root));
	t.agents = card;
	return card;
}

/** Show one subagent's transcript in its card, or (undefined) go back to the list. */
function selectSubagent(card: AgentCard, sub: Subagent | undefined) {
	card.selected = sub;
	card.list.hidden = !!sub;
	card.detail.hidden = !sub;
	if (sub) {
		card.body.replaceChildren(sub.log);
		syncSubagentTitle(sub);
		card.stick = true;
		touched();
	} else {
		card.body.replaceChildren();
	}
}

function syncSubagentTitle(sub: Subagent) {
	if (sub.card.selected !== sub) return;
	sub.card.title.replaceChildren(el("span", css.name, sub.name), el("span", css.summary, sub.summary));
}

function subagentCall(role: Role, turn: number, e: ToolEvent) {
	const p = panes[role];
	let sub = p.subagents.get(e.id);
	if (!sub) {
		const card = agentCard(role, turn);
		const li = card.list.appendChild(el("li"));
		const item = li.appendChild(el("button", css.agentItem));
		item.type = "button";
		item.append(el("span", css.mark), el("span", css.name), el("span", css.summary), el("span", css.agentStatus));
		const log = el("div", css.agentLog);
		log.dataset.empty = "No output yet";
		const s: Subagent = (sub = { card, item, name: e.name, summary: e.summary, status: "running", log, block: null });
		item.addEventListener("click", () => selectSubagent(card, s));
		p.subagents.set(e.id, sub);
	}
	if (e.summary) sub.summary = e.summary;
	sub.name = e.name.replace(/^(Agent|Task)\((.*)\)$/, "$2");
	sub.status = e.status === "started" ? "running" : e.status === "failed" ? "failed" : "done";
	if (e.status === "failed" && e.output) sub.log.append(el("div", css.error, e.output));
	const item = sub.item;
	item.querySelector(`.${css.name}`)!.textContent = sub.name;
	item.querySelector(`.${css.summary}`)!.textContent = sub.summary;
	item.querySelector(`.${css.agentStatus}`)!.textContent = sub.status;
	item.title = `${sub.name}: ${sub.summary}`;
	setStatus(item, e.status);
	syncSubagentTitle(sub);
	const subs = [...p.subagents.values()].filter((x) => x.card === sub.card);
	const running = subs.filter((x) => x.status === "running").length;
	sub.card.count.textContent = `${subs.length} \u00b7 ${running ? `${running} running` : "all finished"}`;
	touched();
}

/** Text from a subagent goes to its own transcript. */
function subagentText(role: Role, parentId: string, text: string) {
	const sub = panes[role].subagents.get(parentId);
	if (!sub) return;
	if (!sub.block) sub.block = sub.log.appendChild(el("div", css.text));
	streamText(sub.block, text, replaying);
	if (sub.card.selected === sub) touched();
}

/** Claude's one-line summary of some tool calls: they collapse under it. */
function toolSummary(role: Role, turn: number, summary: string, ids: string[]) {
	const p = panes[role];
	const t = turnBox(role, turn);
	// The top-level transcript items holding those calls (a call, its group, or its subagent calls).
	const items = new Set<Element>();
	for (const id of ids) {
		const row = p.tools.get(id)?.row;
		if (!row) continue;
		let top: Element = row;
		while (top.parentElement && top.parentElement !== t.box) top = top.parentElement;
		if (top.parentElement !== t.box || top.classList.contains(css.toolSummary)) continue;
		items.add(top);
		const next = top.nextElementSibling;
		if (top === row && next?.classList.contains(css.subtools)) items.add(next);
	}
	if (!items.size) return;
	const ordered = [...t.box.children].filter((c) => items.has(c));
	const box = el("details", css.toolSummary);
	const head = box.appendChild(el("summary"));
	head.append(el("span", css.mark), el("span", css.name, summary), el("span", css.count));
	head.title = summary;
	const list = box.appendChild(el("div", css.toolGroupList));
	ordered[0]!.before(enter(box));
	list.append(...ordered);
	syncGroup(box);
	// Later calls start a new run rather than joining a group that is now inside the summary.
	t.group = undefined;
	t.kind = "tool-summary";
	touched();
}

/** A group's or summary's call count and combined status (subagent calls not counted). */
function syncGroup(box: HTMLElement) {
	const rows = [...box.querySelectorAll<HTMLElement>(`.${css.tool}`)].filter((r) => !r.parentElement?.classList.contains(css.subtools));
	const status = rows.some((r) => r.dataset.status === "failed") ? "failed" : rows.every((r) => r.dataset.status === "completed") ? "completed" : "running";
	box.querySelector(`:scope > summary .${css.count}`)!.textContent = `${rows.length} call${rows.length === 1 ? "" : "s"}`;
	// A run of Read calls shows which files were read without having to expand it.
	const span = box.querySelector<HTMLElement>(`:scope > summary > .${css.summary}`);
	if (span) {
		const paths = rows.map((r) => r.querySelector(`:scope > summary .${css.summary}`)?.textContent ?? "");
		span.textContent = paths.map(baseName).filter(Boolean).join(", ");
		span.parentElement!.title = paths.join("\n");
	}
	// A lone call under a summary shows its details directly, without repeating its own row.
	const single = rows.length === 1;
	box.classList.toggle(css.single, single);
	if (single && !(rows[0] as HTMLDetailsElement).open) (rows[0] as HTMLDetailsElement).open = true;
	setStatus(box, status);
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

/** Consecutive top-level calls to the same tool collapse into one group row showing the call count. */
function addTopLevel(t: Turn, name: string, row: HTMLDetailsElement) {
	const g = t.kind === "tool" ? t.group : undefined;
	if (!g || g.name !== name) {
		t.box.append(enter(row));
		t.group = { name, first: row };
	} else {
		if (!g.list) {
			const box = el("details", css.toolGroup);
			const summary = box.appendChild(el("summary"));
			summary.append(el("span", css.mark), el("span", css.name, name), ...(name === "Read" ? [el("span", css.summary)] : []), el("span", css.count));
			g.list = box.appendChild(el("div", css.toolGroupList));
			g.first.before(box);
			const sub = g.first.nextElementSibling?.classList.contains(css.subtools) ? g.first.nextElementSibling : null;
			g.list.append(g.first);
			if (sub) g.list.append(sub);
		}
		g.list.append(row);
	}
	t.kind = "tool";
}


/** Set a tool row's or group's status and its check, cross or spinner mark. */
function setStatus(row: HTMLElement, status: string) {
	row.dataset.status = status;
	row.querySelector(`:scope > summary .${css.mark}, :scope > .${css.mark}`)!.replaceChildren(status === "failed" ? icon("cross") : status === "completed" ? icon("check") : el("span", css.spin));
}

const SHOWN_TYPES = new Set<string>(IMAGE_TYPES);

/** Image thumbnails; clicking one opens it full size (the viewer is loaded on first use). */
function imageThumbs(images: { mimeType: string; data: string }[], cls: string, label: string): HTMLElement {
	const box = el("div", cls);
	images.forEach((img, i) => {
		if (!SHOWN_TYPES.has(img.mimeType)) return;
		const src = `data:${img.mimeType};base64,${img.data}`;
		const alt = images.length > 1 ? `${label} ${i + 1}` : label;
		const button = box.appendChild(el("button", css.image));
		button.type = "button";
		button.title = "View full size";
		const im = button.appendChild(el("img"));
		im.src = src;
		im.alt = alt;
		im.decoding = "async";
		im.addEventListener("load", touched, { once: true });
		button.addEventListener("click", () => void import("./lightbox.ts").then((m) => m.openImage(src, alt)));
	});
	return box;
}

/** An image an agent or tool returned: under its subagent if it has one, else in the turn. */
function agentImage(role: Role, turn: number, a: Extract<AgentEvent, { type: "image" }>) {
	const p = panes[role];
	const box = imageThumbs([a], css.images, "Image from the agent");
	const sub = a.parentId ? p.subagents.get(a.parentId) : undefined;
	const subLog = sub?.log ?? (a.parentId ? p.tools.get(a.parentId)?.row.closest<HTMLElement>(`.${css.agentLog}`) : null);
	if (subLog) {
		subLog.append(box);
		if (sub) sub.block = null;
	} else {
		const t = turnBox(role, turn);
		t.box.append(enter(box));
		t.kind = "image";
	}
	touched();
}

function userMessage(e: UserEvent): HTMLElement {
	const images = e.images?.length ? imageThumbs(e.images, css.userImages, "Attached image") : undefined;
	if (e.source !== "steer" && !images) return el("div", css.user, e.text);
	// Same bubble as any message, with the images above it and, for a steer, a quiet status line under it.
	const wrap = el("div", css.userWrap);
	if (images) wrap.append(images);
	if (e.text) wrap.append(el("div", css.user, e.text));
	if (e.source !== "steer") return wrap;
	wrap.id = `steer-${e.role}-${e.id}`;
	const meta = wrap.appendChild(el("div", css.steerMeta));
	if (e.queued) {
		wrap.classList.add(css.queued);
		meta.append(el("span", null, "Queued for when this turn ends"));
		const now = meta.appendChild(el("button", css.sendNow, "Send now"));
		now.type = "button";
		now.title = "Stop the current turn and send this right away";
		now.onclick = () => {
			now.disabled = true;
			send({ type: "sendNow", role: e.role });
		};
	} else meta.append(el("span", null, "Sent mid-turn"));
	return wrap;
}

function steerDelivered(role: Role, ids: string[]) {
	for (const id of ids) {
		const wrap = document.getElementById(`steer-${role}-${id}`);
		if (!wrap) continue;
		wrap.classList.remove(css.queued);
		wrap.querySelector(`.${css.steerMeta}`)!.replaceChildren(el("span", null, "Sent"));
	}
}

function permissionCard(e: Extract<SessionEvent, { type: "permission" }>) {
	const card = el("div", css.perm);
	card.id = `perm-${e.id}`;
	card.append(el("div", css.permTitle, `Allow ${e.tool}?`), el("div", `${css.permSummary} ${ui.mono}`, e.summary));
	const actions = card.appendChild(el("div", css.permActions));
	const allow = actions.appendChild(el("button", ui.primary, "Allow"));
	const deny = actions.appendChild(el("button", null, "Deny"));
	allow.onclick = () => send({ type: "permission", id: e.id, allow: true });
	deny.onclick = () => send({ type: "permission", id: e.id, allow: false });
	return card;
}

export function clearPane(p: Pane) {
	p.log.replaceChildren();
	p.turns.clear();
	p.tools.clear();
	p.subagents.clear();
	p.dock.replaceChildren();
	p.stick = true;
}

/** The status line of the progress indicator above the composer. */
function progress(role: Role, a: AgentEvent) {
	let label: string | undefined;
	if (a.type === "thinking" && !a.parentId) label = "Thinking";
	else if (a.type === "text" && !a.parentId) label = "Writing";
	else if (a.type === "tool") {
		const running = [...panes[role].subagents.values()].filter((x) => x.status === "running").length;
		if (a.status === "started") label = isSubagentCall(a) && !a.parentId ? `Running ${a.name.replace(/^(Agent|Task)\((.*)\)$/, "$2")} subagent` : `Running ${a.name}${a.summary ? ` \u00b7 ${a.summary}` : ""}`;
		else if (running) label = `Waiting on ${running} subagent${running === 1 ? "" : "s"}`;
		else label = "Working";
	}
	const p = panes[role];
	if (label && p.busyLabel.textContent !== label) p.busyLabel.textContent = label;
}

/** Render one transcript event; other events are ignored. */
export function renderEvent(e: SessionEvent): void {
	switch (e.type) {
		case "user":
			append(e.role, userMessage(e));
			break;
		case "steer-delivered":
			steerDelivered(e.role, e.ids);
			break;
		case "turn-start":
			turnBox(e.role, e.turn);
			break;
		case "agent": {
			const a = e.event;
			progress(e.role, a);
			if (a.type === "text" || a.type === "thinking") {
				if (!a.text) break;
				// Subagent output we cannot place (no known subagent) is dropped, as before.
				if (a.parentId) {
					if (a.type === "text") subagentText(e.role, a.parentId, a.text); // subagent thinking is not shown
				}
				else streamInto(e.role, e.turn, a.type, a.text);
			} else if (a.type === "tool") toolRow(e.role, e.turn, a);
			else if (a.type === "tool-summary") toolSummary(e.role, e.turn, a.summary, a.toolIds);
			else if (a.type === "image") agentImage(e.role, e.turn, a);
			else if (a.type === "notice") {
				const t = turnBox(e.role, e.turn);
				t.box.append(enter(el("div", css.notice, a.text)));
				t.kind = "notice";
				touched();
			}
			break;
		}
		case "turn-end": {
			const bits: string[] = [];
			if (e.stopReason === "cancelled") bits.push("interrupted");
			else if (e.stopReason !== "end_turn" && e.stopReason !== "success") bits.push(`stopped: ${e.stopReason}`);
			if (e.costUsd != null) bits.push(money(e.costUsd));
			if (bits.length) turnBox(e.role, e.turn).box.append(el("div", css.turnEnd, bits.join(" · ")));
			touched();
			break;
		}
		case "phase":
			appendAll(undefined, () => el("div", css.phase, cap(e.text)));
			break;
		case "loop-end": {
			const cost = e.costUsd != null ? ` · ${money(e.costUsd)}` : "";
			const why = STOPPED[e.stopped] ?? e.stopped;
			appendAll(undefined, () => el("div", `${css.phase} ${css.end}`, `Loop finished: ${why} (${e.rounds} round${e.rounds === 1 ? "" : "s"})${cost}`));
			break;
		}
		case "permission":
			append(e.role, permissionCard(e));
			break;
		case "permission-resolved": {
			const card = document.getElementById(`perm-${e.id}`);
			if (card) {
				card.classList.add(css.resolved);
				card.querySelector(`.${css.permActions}`)!.replaceChildren(el("span", e.allow ? css.allowed : css.denied, e.allow ? "Allowed" : "Denied"));
			}
			break;
		}
		case "cleared":
			clearPane(panes[e.role]);
			break;
		case "info":
			appendAll(e.role, () => el("div", css.info, e.text));
			break;
		case "error":
			appendAll(e.role, () => el("div", css.error, e.message));
			break;
	}
}
