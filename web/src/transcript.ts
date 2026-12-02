// Renders session events into each pane's transcript.

import type { SessionEvent } from "../../src/session.ts";
import { type AgentEvent, IMAGE_TYPES, imageMimeType, inputPath, isReadTool, OTHER_OPTION, type Role } from "../../src/types.ts";
import { send, token } from "./connection.ts";
import { cap, el, icon, money, ui } from "./dom.ts";
import { type AgentCard, type Pane, panes, setBusyLabel, type Subagent, type Turn } from "./panes.ts";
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
function enter<T extends Element>(node: T, cls = css.enter): T {
	if (replaying) return node;
	node.classList.add(cls);
	node.addEventListener("animationend", () => node.classList.remove(cls), { once: true });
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
		// Keep the raw stream aside and show it trimmed, so no blank line trails (or leads) the trace.
		const all = (body.dataset.raw ?? "") + text;
		body.dataset.raw = all;
		body.textContent = all.trim();
		const wrap = body.parentElement!;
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
	/** Inline preview of an image the call read or returned, right after the row. */
	preview?: HTMLElement;
}

function renderToolBody(d: ToolData) {
	if (d.row.open) d.body.replaceChildren(...renderDetails(d.input, d.output, d.failed, d.name));
}

const isSubagentCall = (e: ToolEvent) => /^(Agent|Task)\b/.test(e.name);
const HANDBACK = "SubagentHandback";
/** Reports longer than this start collapsed. */
const HANDBACK_COLLAPSE_CHARS = 900;

/** A collapsible report card: "<title> <who> <summary>" heading over the rendered markdown body. */
function reportCard(id: string, cls: string, title: string, who: string, summary: string | undefined, tooltip: string, body: string): HTMLDetailsElement {
	const d = el("details", cls);
	d.id = id;
	d.open = body.length <= HANDBACK_COLLAPSE_CHARS;
	const head = d.appendChild(el("summary"));
	head.append(el("span", css.mark), el("span", css.handbackTitle, title), el("span", css.name, who));
	if (summary) head.append(el("span", css.summary, summary));
	head.title = tooltip;
	renderRich(d.appendChild(el("div", `${css.text} ${css.handbackBody}`)), body);
	return d;
}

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
		const d = reportCard(id, css.handback, "Report", who, sub?.summary, `Report from ${who}${e.parentId ? ` (${e.parentId})` : ""}`, message || "(empty report)");
		card = d;
		placeCard(role, turn, sub, d);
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
		summary.append(el("span", css.mark), el("span", css.name, e.name), el("span", css.desc), el("span", css.summary, e.summary));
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
	if (e.input !== undefined) d.input = e.input;
	const sum = row.querySelector<HTMLElement>(`:scope > summary .${css.summary}`)!;
	// A read shows the file it read, not the bare tool name some backends title it with.
	const text = (isReadTool(e.name) ? inputPath(d.input) : undefined) ?? e.summary;
	// The call's own description (e.g. Bash's), when the backend reports one, labels the row ahead of its command.
	const desc = row.querySelector<HTMLElement>(`:scope > summary .${css.desc}`)!;
	if (e.description && desc.textContent !== e.description) desc.textContent = e.description;
	if (text && sum.textContent !== text) sum.textContent = text;
	const label = desc.textContent ? `${desc.textContent}\n${e.name} ${sum.textContent ?? ""}` : `${e.name} ${sum.textContent ?? ""}`;
	if (sum.parentElement!.title !== label) sum.parentElement!.title = label;
	if (e.output !== undefined) d.output = e.output;
	d.failed = e.status === "failed";
	setStatus(row, e.status);
	if (e.status === "completed" && !d.preview && isReadTool(e.name)) {
		const path = inputPath(d.input);
		if (path && imageMimeType(path)) toolPreview(d, `/read-image?token=${encodeURIComponent(token ?? "")}&path=${encodeURIComponent(path)}`, path);
	}
	renderToolBody(d);
	const group = row.closest<HTMLElement>(`.${css.toolGroup}`);
	if (group) syncGroup(group);
	const outer = row.closest<HTMLElement>(`.${css.toolSummary}`);
	if (outer) syncGroup(outer);
}

function agentCard(role: Role, turn: number): AgentCard {
	const t = turnBox(role, turn);
	if (t.agents) return t.agents;
	const p = panes[role];
	// A newer turn's card replaces the previous one; leave any subagent view it had open.
	for (const o of p.turns.values()) if (o.agents?.selected) selectSubagent(role, o.agents, undefined);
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
	const main = list.appendChild(el("li")).appendChild(el("button", css.agentItem));
	main.type = "button";
	main.setAttribute("aria-pressed", "true");
	main.append(el("span", css.name, "Main agent"));
	// The subagent view shown in the pane log in place of the main transcript.
	const view = el("div", css.agentView);
	const bar = view.appendChild(el("div", css.agentsDetailBar));
	const back = bar.appendChild(el("button", `${ui.ghost} ${css.agentsBack}`, "\u2190 Main agent"));
	back.type = "button";
	const title = bar.appendChild(el("span", css.agentsDetailTitle));
	const card: AgentCard = { list, count, main, view, title };
	main.addEventListener("click", () => selectSubagent(role, card, undefined));
	back.addEventListener("click", () => selectSubagent(role, card, undefined));
	p.dock.replaceChildren(enter(root));
	t.agents = card;
	return card;
}

/** Show one subagent's transcript in the pane log, or (undefined) go back to the main transcript. */
function selectSubagent(role: Role, card: AgentCard, sub: Subagent | undefined) {
	const p = panes[role];
	const prev = card.selected;
	if (prev === sub) return;
	if (!prev) card.mainScroll = { top: p.log.scrollTop, stick: p.stick };
	card.selected = sub;
	for (const b of card.list.querySelectorAll<HTMLElement>(`.${css.agentItem}`)) {
		const on = b === (sub ? sub.item : card.main);
		b.setAttribute("aria-pressed", String(on));
	}
	if (sub) {
		card.view.replaceChildren(card.view.firstElementChild!, sub.log);
		syncSubagentTitle(sub);
		p.log.append(card.view);
		p.log.dataset.view = "subagent";
		p.log.scrollTop = 0;
		p.stick = true;
		touched();
	} else {
		card.view.remove();
		delete p.log.dataset.view;
		const m = card.mainScroll;
		p.stick = m?.stick ?? true;
		p.log.scrollTop = p.stick ? p.log.scrollHeight : (m?.top ?? 0);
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
		const li = card.list.appendChild(enter(el("li"), css.spawn));
		const item = li.appendChild(el("button", css.agentItem));
		item.type = "button";
		item.append(el("span", css.mark), el("span", css.name), el("span", css.summary), el("span", css.agentStatus));
		const log = el("div", css.agentLog);
		log.dataset.empty = "No output yet";
		const s: Subagent = (sub = { card, item, name: e.name, summary: e.summary, status: "running", log, block: null });
		item.addEventListener("click", () => selectSubagent(role, card, s));
		p.subagents.set(e.id, sub);
	}
	if (e.summary) sub.summary = e.summary;
	if (e.agentId) sub.agentId = e.agentId;
	const prompt = e.input && typeof e.input === "object" ? (e.input as Record<string, unknown>).prompt : undefined;
	if (typeof prompt === "string" && prompt.trim() && !sub.log.querySelector(`[id="task-${role}-${e.id}"]`)) {
		// The task the parent gave it: the subagent's first message, from its parent rather than the user.
		const d = messageCard(`task-${role}-${e.id}`, "Task", `from ${cap(role)}`, `Task ${cap(role)} gave this subagent`, prompt);
		sub.log.prepend(d);
	}
	sub.name = e.name.replace(/^(Agent|Task)\((.*)\)$/, "$2");
	sub.status = e.status === "started" ? "running" : e.status === "failed" ? "failed" : "done";
	if (e.status === "failed" && e.output) sub.log.append(el("div", css.error, e.output));
	if (e.status === "completed" && e.output?.trim()) subagentReport(role, turn, e.id, sub, e.output);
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

/** A subagent's final result (its Agent/Task call's output), shown in the main transcript as a markdown card. */
function subagentReport(role: Role, turn: number, id: string, sub: Subagent, output: string) {
	const cardId = `subreport-${role}-${id}`;
	if (document.getElementById(cardId)) return;
	const d = reportCard(cardId, `${css.handback} ${css.subagentReport}`, "Subagent report", sub.name, sub.summary, `Report from the ${sub.name} subagent`, output);
	setStatus(d, "completed");
	placeCard(role, turn, undefined, d);
}

/** A message between agents: an open card with the body as markdown and the other party as a label. */
function messageCard(id: string, title: string, who: string, tooltip: string, body: string): HTMLDetailsElement {
	const d = reportCard(id, `${css.handback} ${css.message}`, title, who, undefined, tooltip, body || "(empty message)");
	d.querySelector(`:scope > summary .${css.mark}`)!.replaceChildren(icon("send"));
	return d;
}

/** Where a message goes: a subagent's log, or the pane's turn (main agent). */
function placeCard(role: Role, turn: number, sub: Subagent | undefined, d: HTMLElement) {
	if (sub) {
		sub.log.append(d);
		sub.block = null;
		if (sub.card.selected === sub) touched();
	} else {
		const t = turnBox(role, turn);
		t.box.append(enter(d));
		t.kind = "handback";
		touched();
	}
}

/** A message one agent sent another (SendMessage): a report in the sender's view, a labelled message in the recipient's. */
function agentMessage(role: Role, turn: number, e: Extract<AgentEvent, { type: "agent-message" }>) {
	if (document.getElementById(`msg-out-${role}-${e.id}`)) return;
	const subs = panes[role].subagents;
	const from = e.parentId ? subs.get(e.parentId) : undefined;
	const fromName = from?.name ?? cap(role);
	const target = [...subs.values()].find((x) => x !== from && (x.agentId === e.to || x.name === e.to));
	// A subagent writing to someone we can't place is writing to its parent, the main agent.
	const toMain = !target && !!e.parentId;
	const toName = target?.name ?? (toMain ? cap(role) : e.to);
	placeCard(role, turn, from, messageCard(`msg-out-${role}-${e.id}`, "Message", `to ${toName}`, `Message from ${fromName} to ${e.to}`, e.text));
	if (target || toMain) placeCard(role, turn, target, messageCard(`msg-in-${role}-${e.id}`, "Message", `from ${fromName}`, `Message from ${fromName}`, e.text));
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
		if (top === row) for (const x of trailing(row)) items.add(x);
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
	const count = box.querySelector(`:scope > summary .${css.count}`)!;
	// A run of reads shows "Read 3 files"; the paths are on each row and in the tooltip.
	if (box.dataset.read !== undefined) {
		count.textContent = `${rows.length} file${rows.length === 1 ? "" : "s"}`;
		count.parentElement!.title = rows.map((r) => r.querySelector(`:scope > summary .${css.summary}`)?.textContent ?? "").filter(Boolean).join("\n");
	} else count.textContent = `${rows.length} call${rows.length === 1 ? "" : "s"}`;
	// A lone call under a summary shows its details directly, without repeating its own row.
	const single = rows.length === 1;
	box.classList.toggle(css.single, single);
	if (single && !(rows[0] as HTMLDetailsElement).open) (rows[0] as HTMLDetailsElement).open = true;
	setStatus(box, status);
}

/** The elements that travel with a tool row: its nested subagent calls and its image preview. */
function trailing(row: Element): Element[] {
	const out: Element[] = [];
	for (let n = row.nextElementSibling; n && (n.classList.contains(css.subtools) || n.classList.contains(css.toolPreview)); n = n.nextElementSibling) out.push(n);
	return out;
}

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
			summary.append(el("span", css.mark), el("span", css.name, isReadTool(name) ? "Read" : name), el("span", css.count));
			if (isReadTool(name)) box.dataset.read = "";
			g.list = box.appendChild(el("div", css.toolGroupList));
			g.first.before(box);
			const after = trailing(g.first);
			g.list.append(g.first, ...after);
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

/** One thumbnail button; clicking it opens the image full size (the viewer is loaded on first use). */
function thumb(src: string, alt: string): HTMLButtonElement {
	const button = el("button", css.image);
	button.type = "button";
	button.title = "View full size";
	const im = button.appendChild(el("img"));
	im.src = src;
	im.alt = alt;
	im.decoding = "async";
	im.addEventListener("load", touched, { once: true });
	button.addEventListener("click", () => void import("./lightbox.ts").then((m) => m.openImage(src, alt)));
	return button;
}

/** Image thumbnails from base64 data. */
function imageThumbs(images: { mimeType: string; data: string }[], cls: string, label: string): HTMLElement {
	const box = el("div", cls);
	images.forEach((img, i) => {
		if (!SHOWN_TYPES.has(img.mimeType)) return;
		box.append(thumb(`data:${img.mimeType};base64,${img.data}`, images.length > 1 ? `${label} ${i + 1}` : label));
	});
	return box;
}

/** Show (or replace) a tool call's inline image preview, right after its row. A preview that fails to load is removed. */
function toolPreview(d: ToolData, src: string, alt: string) {
	const box = el("div", `${css.images} ${css.toolPreview}`);
	const button = box.appendChild(thumb(src, alt));
	button.querySelector("img")!.addEventListener("error", () => {
		box.remove();
		if (d.preview === box) d.preview = undefined;
	}, { once: true });
	if (d.preview) d.preview.replaceWith(box);
	else d.row.after(box);
	d.preview = box;
	touched();
}

/** An image an agent or tool returned: under the tool row that returned it, else under its subagent, else in the turn. */
function agentImage(role: Role, turn: number, a: Extract<AgentEvent, { type: "image" }>) {
	const p = panes[role];
	if (!SHOWN_TYPES.has(a.mimeType)) return;
	const tool = a.parentId ? p.tools.get(a.parentId) : undefined;
	if (tool) return toolPreview(tool, `data:${a.mimeType};base64,${a.data}`, `Image from ${tool.name}`);
	const box = imageThumbs([a], css.images, "Image from the agent");
	const sub = a.parentId ? p.subagents.get(a.parentId) : undefined;
	const subLog = sub?.log;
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

/** The user's message bubble, rendered as markdown (DOM nodes only, so no HTML in it is ever interpreted). */
function userBubble(text: string): HTMLElement {
	const b = el("div", css.user);
	renderRich(b, text);
	return b;
}

function userMessage(e: UserEvent): HTMLElement {
	const images = e.images?.length ? imageThumbs(e.images, css.userImages, "Attached image") : undefined;
	if (e.source !== "steer" && !images) return userBubble(e.text);
	// Same bubble as any message, with the images above it and, for a steer, a quiet status line under it.
	const wrap = el("div", css.userWrap);
	if (images) wrap.append(images);
	if (e.text) wrap.append(userBubble(e.text));
	if (e.source !== "steer") return wrap;
	wrap.id = `steer-${e.role}-${e.id}`;
	if (e.queued) {
		const meta = wrap.appendChild(el("div", css.steerMeta));
		wrap.classList.add(css.queued);
		meta.append(el("span", null, "Queued for when this turn ends"));
		const now = meta.appendChild(el("button", css.sendNow, "Send now"));
		now.type = "button";
		now.title = "Stop the current turn and send this right away";
		now.onclick = () => {
			now.disabled = true;
			send({ type: "sendNow", role: e.role });
		};
	}
	return wrap;
}

/** Put a steer where it happened: inside its turn, after the output so far (later output starts new blocks
 *  below it), or at the end of the log when it has no known turn. */
function placeSteer(role: Role, turn: number | undefined, node: HTMLElement) {
	const t = turn === undefined ? undefined : panes[role].turns.get(turn);
	if (t) {
		t.box.append(node);
		t.block = null;
		t.kind = "steer";
	} else panes[role].log.append(node);
	touched();
}

function steerDelivered(role: Role, ids: string[], turn: number | undefined) {
	for (const id of ids) {
		const wrap = document.getElementById(`steer-${role}-${id}`);
		if (!wrap) continue;
		// A queued steer goes with a later turn: move it to the point it was actually sent.
		placeSteer(role, turn, wrap);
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

/** Questions an agent asks: a radio (or checkbox, for multiSelect) group per question with each option's
 *  description; picking "Other" reveals a field for the user's own answer. */
function questionCard(e: Extract<SessionEvent, { type: "question" }>) {
	const card = el("div", `${css.perm} ${css.question}`);
	card.id = `question-${e.id}`;
	const groups = e.questions.map((q, qi) => {
		const group = card.appendChild(el("fieldset", css.qGroup));
		if (q.header) group.append(el("legend", css.qHeader, q.header));
		group.append(el("div", css.permTitle, q.question));
		const name = `q-${e.id}-${qi}`;
		const inputs = q.options.map((o) => {
			const label = group.appendChild(el("label", css.qOption));
			const input = label.appendChild(el("input"));
			input.type = q.multiSelect ? "checkbox" : "radio";
			input.name = name;
			input.value = o.label;
			const text = label.appendChild(el("span", css.qText));
			text.append(el("span", css.qLabel, o.label));
			if (o.description) text.append(el("span", css.qDesc, o.description));
			return input;
		});
		const other = group.appendChild(el("input", css.qOther));
		other.type = "text";
		other.placeholder = "Describe your answer";
		other.hidden = true;
		const otherInput = inputs.find((i) => i.value === OTHER_OPTION);
		const sync = () => {
			other.hidden = !otherInput?.checked;
			if (!other.hidden) other.focus();
		};
		for (const i of inputs) i.onchange = sync;
		return { inputs, other };
	});
	const actions = card.appendChild(el("div", css.permActions));
	const submit = actions.appendChild(el("button", ui.primary, "Submit"));
	const dismiss = actions.appendChild(el("button", null, "Dismiss"));
	submit.onclick = () =>
		send({
			type: "question",
			id: e.id,
			answers: groups.map(({ inputs, other }) => {
				const selected = inputs.filter((i) => i.checked).map((i) => i.value);
				return selected.includes(OTHER_OPTION) ? { selected, other: other.value } : { selected };
			}),
		});
	dismiss.onclick = () => send({ type: "question", id: e.id });
	return card;
}

export function clearPane(p: Pane) {
	p.log.replaceChildren();
	p.turns.clear();
	p.tools.clear();
	p.subagents.clear();
	p.dock.replaceChildren();
	delete p.log.dataset.view;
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
	if (label) setBusyLabel(panes[role].busy, label);
}

/** Render one transcript event; other events are ignored. */
export function renderEvent(e: SessionEvent): void {
	switch (e.type) {
		case "user":
			if (e.source === "steer") placeSteer(e.role, e.turn, enter(userMessage(e)));
			else append(e.role, userMessage(e));
			break;
		case "steer-delivered":
			steerDelivered(e.role, e.ids, e.turn);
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
			else if (a.type === "agent-message") agentMessage(e.role, e.turn, a);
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
		case "question":
			append(e.role, questionCard(e));
			break;
		case "question-resolved": {
			const card = document.getElementById(`question-${e.id}`);
			if (card) {
				card.classList.add(css.resolved);
				for (const i of card.querySelectorAll("input")) i.disabled = true;
				card.querySelector(`.${css.permActions}`)!.replaceChildren(el("span", e.answers ? css.allowed : css.denied, e.answers ? "Answered" : "Dismissed"));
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
