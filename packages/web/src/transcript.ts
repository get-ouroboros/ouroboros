// Renders session events into each pane's transcript.

import { eventTime, formatDuration, lowerLabel, markSuggestion, modelEffortLabel, paneRoles, primaryRole, roleLabel, send, sessionId, store, suggestionStatus, token } from "@get-ouroboros/ouroboros-client";
import { type AgentEvent, type FileRef, formatBytes, LOOP_SENTINEL, IMAGE_TYPES, imageMimeType, inputPath, isReadTool, NO_SUGGESTIONS, OTHER_OPTION, type OutstandingQuestion, type Question, type QuestionAnswer, relativePath, countdownText, parseScheduleInput, type Role, type SessionEvent, parseLimitError, resetIn, turnOk, WAIT_TOOL_NAME } from "@get-ouroboros/ouroboros-protocol";
import { flash } from "./flash.ts";
import { confirmDialog } from "./confirm.ts";
import { autoFocus, cap, copyButton, el, icon, money, spinner, ui } from "./dom.ts";
import { eventImageUrl } from "./attachments.ts";
import { appendToLog, isFoot, isQueued, lastAboveQueued, setQueued } from "./logFoot.ts";
import { type AgentCard, type Pane, panes, editSettings, resendLocked, sendMessage, setBusyLabel, setContext, type Subagent, viewSubagent, type Turn } from "./panes.ts";
import { setRoleAgents, unfoldAgents } from "./sidebar.ts";
import { renderDetails } from "./toolDetails.ts";
import css from "./transcript.module.css";
import { suggestionCard } from "./suggestion.ts";
import { renderRich } from "./markdown.ts";
import { ANSWERS_HEAD, outstandingQuestions, resolveOutstandingBlock, withdrawOutstandingQuestion } from "./outstanding.ts";
import { agentGroup } from "./agentGroups.ts";
import { SUBAGENT_SHORTCUT } from "./subagentKeys.ts";
import { clearCustomCalls, pruneCustomCalls, renderCustomCall, stopCustomCalls } from "./toolRenderers.ts";
import { clearLog } from "./paneBanner.ts";
import { clearPending, dropPending } from "./pendingUpload.ts";
import { paneCutoffChanged } from "./paneCutoff.ts";
import { notifyEvent } from "./notify.ts";
import { clearTasks, endTasks, removeTask, stopControls, taskEvent } from "./tasks.ts";
import { chevron, STOPPED_MARK, statusMark, toolIcon } from "./toolIcons.ts";
import { type Intercept, onStreamFrame, streamedText, streamText } from "./stream.ts";

const STOPPED: Record<string, string> = { "no-suggestions": "no more suggestions", "max-rounds": "round limit reached", cancelled: "stopped", error: "error" };

/** The tool event, with the optional detail fields backends may report. */
type ToolEvent = Extract<AgentEvent, { type: "tool" }>;
type UserEvent = Extract<SessionEvent, { type: "user" }>;

/** The reply with markdown emphasis and code markers stripped, to spot a bare NO_SUGGESTIONS. */
function bareReply(text: string): string {
	return text.replace(/[\s*`.]+/g, " ").trim();
}

/** A reply that is just the simplifier's NO_SUGGESTIONS marker shows as a check and a plain description;
 * a short reply that may still turn into it is held back, so the marker never flashes raw. */
const noSuggestions: Intercept = (text) => {
	const bare = bareReply(text);
	if (bare === NO_SUGGESTIONS) {
		const note = el("div", css.noSuggestions);
		note.append(icon("check"), el("span", null, "No suggestions — nothing worth changing."));
		return note;
	}
	if (bare && NO_SUGGESTIONS.startsWith(bare) && text.length < 40) return "hold";
	return undefined;
};

/** The session the transcript shows, as the server's replay names it: the URL has none when the server picked the
 *  default session. */
let shownSession: string | undefined;
export function setShownSession(id: string | undefined) {
	shownSession = id;
}

/** True while history is replayed: no reveal or entrance animations. */
let replaying = false;
export function setReplaying(on: boolean) {
	replaying = on;
	// Calls still running once history is in (a reconnect mid-turn) resume their live timers.
	if (!on) for (const p of Object.values(panes)) for (const d of p.tools.values()) if (d.row.dataset.status === "started") syncTime(d);
}

/** Fade/slide a new transcript item in (once; moving it later must not replay the animation). Not in a hidden
 * tab, where the animation would wait and play on return for an item that is no longer new. */
function enter<T extends Element>(node: T, cls = css.enter): T {
	if (replaying || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return node;
	node.classList.add(cls);
	// Its own animation's end, not one bubbling up from inside it (a tool's icon or status mark).
	const done = (ev: Event) => {
		if (ev.target !== node) return;
		node.classList.remove(cls);
		node.removeEventListener("animationend", done);
	};
	node.addEventListener("animationend", done);
	return node;
}

let scrollQueued = false;
function touched() {
	if (scrollQueued) return;
	scrollQueued = true;
	requestAnimationFrame(() => {
		scrollQueued = false;
		for (const p of Object.values(panes)) {
			// The main log pins itself (see panes.ts); open subagent windows follow their output unless the user scrolled up in them.
			for (const sub of p.subagents.values()) if (sub.stick && sub.root.open && sub.box.parentElement === sub.root) sub.box.scrollTop = sub.box.scrollHeight;
		}
	});
}

onStreamFrame(touched);

function append<T extends Element>(role: Role, node: T): T {
	appendToLog(panes[role].log, enter(node));
	touched();
	return node;
}
const appendAll = (role: Role | undefined, make: () => Element) => (role ? [role] : paneRoles()).filter((r) => panes[r]).forEach((r) => append(r, make()));

/** A model/effort change note: shown only once the pane has chat, and replacing an earlier note for the same
 * setting with no chat since, so repeated picks leave one line. */
function settingNote(role: Role | undefined, setting: string, text: string) {
	for (const r of role ? [role] : paneRoles()) {
		const log = panes[r]?.log;
		if (!log?.querySelector(`.${css.user}, .${css.turn}`)) continue;
		for (let n = lastAboveQueued(log); n instanceof HTMLElement && n.dataset.setting; n = n.previousElementSibling) {
			if (n.dataset.setting === setting) {
				n.remove();
				break;
			}
		}
		const note = el("div", css.info, text);
		note.dataset.setting = setting;
		append(r, note);
	}
}

function turnBox(role: Role, turn: number): Turn {
	const p = panes[role];
	let t = p.turns.get(turn);
	if (!t) {
		t = { box: append(role, el("div", css.turn)), block: null, kind: null };
		p.turns.set(turn, t);
		openTurns.add(t);
	}
	return t;
}

/** Where text streams: a turn, or a subagent's window. */
type StreamTarget = { box: HTMLElement; block: HTMLElement | null; kind: string | null; live?: HTMLElement };

/** Thinking still streaming is marked data-live (animated); it ends when its target gets anything else. */
function endThinking(t: StreamTarget | undefined) {
	if (!t?.live) return;
	delete t.live.dataset.live;
	t.live = undefined;
}

function streamInto(t: StreamTarget, kind: "text" | "thinking" | "narration", text: string) {
	// Each narration event is a whole block of its own, never joined to the one before.
	if (t.kind !== kind || !t.block || kind === "narration") {
		// A whitespace-only delta doesn't open a block, which would show empty.
		if (!text.trim()) return;
		endThinking(t);
		if (kind === "narration") {
			// A faint one-line summary of what the agent wrote before a tool call, shown where its text goes.
			t.block = el("div", css.narration);
			t.box.append(enter(t.block));
		} else if (kind === "thinking") {
			// Thinking always shows expanded, however long it grows.
			const d = el("div", css.thinking);
			t.block = d.appendChild(el("div", css.body));
			t.box.append(enter(d));
			if (!replaying) {
				d.dataset.live = "";
				t.live = d;
			}
		} else {
			// Agent prose sits in a message wrapper that carries its hover actions (Copy).
			const prose = el("div", css.text);
			const node = el("div", `${css.msg} ${css.prose}`);
			node.append(prose, msgActions(() => streamedText(prose)));
			t.box.append(enter(node));
			t.block = prose;
		}
		t.kind = kind;
	}
	// Thinking and narration reveal like a reply, but as trimmed plain text rather than markdown.
	streamText(t.block, text, replaying, kind !== "text", noSuggestions);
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
	/** When the call started (event time), for the live countdown and fire time of a schedule. */
	startedAt?: number;
	/** When the call ended (event time), for its duration. */
	endedAt?: number;
}

const rowData = new WeakMap<HTMLElement, ToolData>();
/** Running calls whose live timer ticks, driven by one shared interval. */
const timed = new Set<ToolData>();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function timeText(d: ToolData): string {
	if (d.startedAt === undefined) return "";
	if (d.row.dataset.status === "started") return replaying ? "" : formatDuration(Date.now() - d.startedAt, true);
	// "Failed" / "Stopped" stand alone; the end time still counts toward a group's total.
	if (d.row.dataset.status !== "completed" || d.endedAt === undefined) return "";
	return formatDuration(d.endedAt - d.startedAt, false);
}

function groupsOf(row: HTMLElement): HTMLElement[] {
	return [row.closest<HTMLElement>(`.${css.toolGroup}`), row.closest<HTMLElement>(`.${css.toolSummary}`)].filter((g): g is HTMLElement => !!g);
}

function tickClock() {
	const groups = new Set<HTMLElement>();
	for (const d of timed) {
		if (!d.row.isConnected || d.row.dataset.status !== "started" || replaying) {
			timed.delete(d);
			continue;
		}
		d.row.querySelector(`:scope > summary .${css.time}`)!.textContent = timeText(d);
		for (const g of groupsOf(d.row)) groups.add(g);
	}
	for (const g of groups) syncGroup(g);
	if (!timed.size && clockTimer !== undefined) {
		clearInterval(clockTimer);
		clockTimer = undefined;
	}
}

/** Show the call's duration in its header and start or stop its live timer per its status. */
function syncTime(d: ToolData) {
	d.row.querySelector(`:scope > summary .${css.time}`)!.textContent = timeText(d);
	if (d.row.dataset.status === "started" && d.startedAt !== undefined && !replaying) {
		timed.add(d);
		clockTimer ??= setInterval(tickClock, 100);
	} else timed.delete(d);
}

function renderToolBody(d: ToolData) {
	if (d.row.open) d.body.replaceChildren(...renderDetails(d.input, d.output, d.failed, d.name, d.startedAt));
}

/** Running one-shot schedule rows with a live countdown, ticked by one shared interval. */
const countdowns = new Map<ToolData, { span: HTMLElement; end: number }>();
let countdownTimer: ReturnType<typeof setInterval> | undefined;

function dropCountdown(d: ToolData) {
	countdowns.get(d)?.span.remove();
	countdowns.delete(d);
	if (!countdowns.size && countdownTimer !== undefined) {
		clearInterval(countdownTimer);
		countdownTimer = undefined;
	}
}

function tickCountdowns() {
	const now = Date.now();
	for (const [d, c] of countdowns) {
		if (!d.row.isConnected || d.row.dataset.status !== "started" || c.end <= now) dropCountdown(d);
		else c.span.textContent = countdownText(c.end - now);
	}
}

/** Show, update or drop the countdown span in a schedule row's header, per its current status. */
function syncCountdown(d: ToolData) {
	const call = d.name === "schedule" && d.row.dataset.status === "started" && d.startedAt !== undefined ? parseScheduleInput(d.input) : undefined;
	const end = call?.kind === "timer" ? d.startedAt! + call.seconds * 1000 : undefined;
	if (end === undefined || end <= Date.now()) {
		dropCountdown(d);
		return;
	}
	const text = countdownText(end - Date.now());
	const existing = countdowns.get(d);
	if (existing?.span.isConnected) {
		existing.end = end;
		existing.span.textContent = text;
		return;
	}
	existing?.span.remove();
	const span = el("span", css.countdown, text);
	d.row.querySelector(`:scope > summary .${css.status}`)!.prepend(span);
	countdowns.set(d, { span, end });
	countdownTimer ??= setInterval(tickCountdowns, 1000);
}

const isSubagentCall = (e: ToolEvent) => /^(Agent|Task)\b/.test(e.name);
const HANDBACK = "SubagentHandback";
/** Reports longer than this start collapsed. */
const HANDBACK_COLLAPSE_CHARS = 900;

/** A collapsible report card: "<title> <who>" heading over the rendered markdown body. */
function reportCard(id: string, cls: string, title: string, who: string, tooltip: string, body: string): HTMLDetailsElement {
	const d = el("details", cls);
	d.id = id;
	d.open = body.length <= HANDBACK_COLLAPSE_CHARS;
	const head = d.appendChild(el("summary"));
	head.append(el("span", css.mark), el("span", css.handbackTitle, title), el("span", css.name, who));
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
		// In the subagent's own window its report reads as its final reply; elsewhere it is a card.
		if (sub) {
			card = replyMessage(id, message || "(empty report)");
			placeIn(sub, card);
			setReportPreview(sub, message);
		} else {
			const who = e.parentId ? "Subagent" : cap(role);
			card = reportCard(id, css.handback, "Report", who, `Report from ${who}${e.parentId ? ` (${e.parentId})` : ""}`, message || "(empty report)");
			placeCard(role, turn, undefined, card);
		}
	}
	if (card.tagName === "DETAILS") setStatus(card, e.status === "started" ? "completed" : e.status);
	touched();
}

/** Gives a main-agent call to its tool's renderer (on its first event and each later one). Returns false when upstream's row should show. */
function customToolRow(role: Role, turn: number, e: ToolEvent): boolean {
	const handled = renderCustomCall(panes[role].custom, role, turn, e, replaying, (node) => {
		// Its own item: calls of the same tool around it are not grouped.
		const t = turnBox(role, turn);
		t.box.append(enter(node));
		t.group = undefined;
		t.kind = "custom-tool";
		touched();
	});
	// A renderer's element may be the call a pane cutoff waits for, or have replaced it.
	paneCutoffChanged(role);
	return handled;
}

function toolRow(role: Role, turn: number, e: ToolEvent, ts?: number) {
	const p = panes[role];
	// Subagent calls (top-level, or made by a subagent) become inline subagent blocks.
	if (p.subagents.has(e.id) || (isSubagentCall(e) && !p.tools.has(e.id) && (!e.parentId || p.subagents.has(e.parentId)))) return subagentCall(role, turn, e);
	if (e.name === HANDBACK) return handbackCard(role, turn, e);
	// Its question card (from the question event) stands for it.
	if (e.name === ASK_TOOL) return;
	let d = p.tools.get(e.id);
	if (!d && customToolRow(role, turn, e)) return;
	if (!d) {
		const row = el("details", css.tool);
		const summary = row.appendChild(el("summary"));
		const main = el("span", css.main);
		main.append(el("span", css.name, e.name), el("span", css.desc), el("span", css.summary, e.summary));
		const status = el("span", css.status);
		status.append(el("span", css.mark), el("span", css.stateText), el("span", css.time));
		const lead = el("span", css.toolIcon);
		lead.append(toolIcon(e.name));
		const chev = el("span", css.chev);
		chev.append(chevron());
		summary.append(lead, main, status, chev);
		row.dataset.tool = e.name;
		const body = row.appendChild(el("div", css.toolBody));
		const nd: ToolData = (d = { row, failed: false, body, name: e.name, startedAt: e.status === "started" ? (ts ?? (replaying ? undefined : Date.now())) : undefined });
		rowData.set(row, nd);
		row.addEventListener("toggle", () => renderToolBody(nd));
		p.tools.set(e.id, d);
		const pd = e.parentId ? p.tools.get(e.parentId) : undefined;
		const sub = e.parentId ? p.subagents.get(e.parentId) : undefined;
		if (sub) placeIn(sub, row);
		else if (pd) {
			if (!pd.children) {
				pd.children = el("div", css.subtools);
				pd.row.after(pd.children);
			}
			pd.children.append(row);
		} else addTopLevel(turnBox(role, turn), e.name, row);
		// Wherever it lands (alone, in a group, under its parent call or in a subagent's log), a new call rises in;
		// not inside a closed block (a collapsed group or subagent), where it would wait and play on opening.
		if (!row.parentElement?.closest("details:not([open])")) enter(row, css.toolEnter);
		// It may be the call a pane cutoff waits for (nested in a turn box, so the log's observer did not see it).
		paneCutoffChanged(role);
		touched();
	}
	const row = d.row;
	if (e.input !== undefined) d.input = e.input;
	// Started with run_in_background: its tool call returns at once and the work goes on as a background task.
	if ((d.input as { run_in_background?: unknown } | undefined)?.run_in_background === true && !row.querySelector(`:scope > summary .${css.bgBadge}`)) {
		const badge = el("span", css.bgBadge, "background");
		badge.title = "Runs in the background; shown above the composer while it runs";
		row.querySelector(`:scope > summary .${css.name}`)!.after(badge);
	}
	const sum = row.querySelector<HTMLElement>(`:scope > summary .${css.summary}`)!;
	// A read shows the file it read (relative to the session's cwd when inside it), not the bare tool name some backends title it with.
	const readPath = isReadTool(e.name) ? inputPath(d.input) : undefined;
	const text = (readPath && relativePath(readPath, store.state?.cwd)) ?? e.summary;
	// The call's own description (e.g. Bash's), when the backend reports one, labels the row ahead of its command.
	const desc = row.querySelector<HTMLElement>(`:scope > summary .${css.desc}`)!;
	if (e.description && desc.textContent !== e.description) desc.textContent = e.description;
	if (text && sum.textContent !== text) sum.textContent = text;
	const label = desc.textContent ? `${desc.textContent}\n${e.name} ${sum.textContent ?? ""}` : `${e.name} ${sum.textContent ?? ""}`;
	const head = row.querySelector<HTMLElement>(":scope > summary")!;
	if (head.title !== label) head.title = label;
	if (e.output !== undefined) d.output = e.output;
	d.failed = e.status === "failed";
	// A call that just failed opens to show its error.
	if (e.status === "failed" && row.dataset.status !== "failed" && !replaying) row.open = true;
	setStatus(row, e.status);
	if (e.status === "completed" || e.status === "failed") d.endedAt = ts ?? (replaying ? undefined : Date.now());
	syncTime(d);
	if (e.status === "completed" && !d.preview && isReadTool(e.name)) {
		const path = inputPath(d.input);
		if (path && imageMimeType(path)) toolPreview(d, `/read-image?token=${encodeURIComponent(token ?? "")}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ""}&path=${encodeURIComponent(path)}`, path);
	}
	syncCountdown(d);
	renderToolBody(d);
	const group = row.closest<HTMLElement>(`.${css.toolGroup}`);
	if (group) syncGroup(group);
	const outer = row.closest<HTMLElement>(`.${css.toolSummary}`);
	if (outer) syncGroup(outer);
}

/** The agent's question tool. Its question card stands for it, so it gets no tool row of its own. */
const ASK_TOOL = "AskUserQuestion";
/** A compact read-only list of questions with the chosen answers; each expands to show every option offered,
 *  with the chosen ones marked. */
function questionsView(questions: Question[], into: HTMLElement = el("div", `${css.perm} ${css.question} ${css.resolved}`), answers?: QuestionAnswer[]) {
	questions.forEach((q, qi) => {
		const group = into.appendChild(el("details", css.qGroup));
		const summary = group.appendChild(el("summary"));
		if (q.header) summary.append(el("div", css.qHeader, q.header));
		summary.append(el("div", css.permTitle, q.question));
		const a = answers?.[qi];
		const chosen = new Set(a?.selected ?? []);
		const picked = [...chosen].map((l) => (l === OTHER_OPTION && a?.other ? a.other : l));
		if (picked.length) summary.append(el("div", css.qDesc, picked.join(" · ")));
		const list = group.appendChild(el("ul", css.qOptions));
		for (const o of q.options ?? []) {
			const item = list.appendChild(el("li", chosen.has(o.label) ? css.qChosen : null));
			item.append(el("span", css.qLabel, o.label === OTHER_OPTION && chosen.has(o.label) && a?.other ? `${o.label}: ${a.other}` : o.label));
			if (o.description) item.append(el("span", css.qDesc, o.description));
		}
	});
	return into;
}

const REPORT_PREVIEW_CHARS = 140;

/** A subagent call's type: as the backend reported it, or (for history saved before it did) read from a name such as
 *  "Agent(implementer)". */
const subagentTypeOf = (e: ToolEvent): string | undefined => e.subagentType ?? /^Agent\((.+)\)$/.exec(e.name)?.[1];

/** Whether the subagent has a row in the sidebar: its card is still the one set in the sidebar slot (a replaced card has
 *  no parent). Not isConnected: during replay on page load the sidebar is not yet in the document. */
const inSidebar = (sub: Subagent | undefined) => !!sub?.item.closest(`.${css.agents}`)?.parentElement;

/** A subagent's inline block: a header (status, name, task, report preview) over a scrollable window of its transcript. */
function subagentBlock(role: Role, turn: number, e: ToolEvent): Subagent {
	const p = panes[role];
	const root = el("details", css.subagent);
	const head = root.appendChild(el("summary"));
	head.append(el("span", css.mark), el("span", css.name), el("span", css.modelLabel), el("span", css.summary), el("span", css.agentStatus), el("span", css.reportPreview));
	const box = root.appendChild(el("div", css.agentLog));
	box.dataset.empty = "No output yet";
	const parent = e.parentId ? p.subagents.get(e.parentId) : undefined;
	const { card, item, group } = dockItem(role, turn, e, parent);
	const sub: Subagent = { id: e.id, root, name: e.name, summary: e.summary, status: "running", box, block: null, kind: null, stick: true, card, item, parent, group, model: e.model, effort: e.effort };
	// Its card changes when a later turn adopts it (see adoptSubagent).
	item.addEventListener("click", () => {
		selectSubagent(role, sub.card, sub);
	});
	box.addEventListener("scroll", () => {
		sub.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
	});
	root.addEventListener("toggle", () => {
		if (root.open && sub.stick) box.scrollTop = box.scrollHeight;
		touched();
	});
	if (parent) placeIn(parent, root);
	else {
		const t = turnBox(role, turn);
		t.box.append(enter(root));
		t.block = null;
		t.kind = "subagent";
	}
	p.subagents.set(e.id, sub);
	return sub;
}

function agentCard(role: Role, turn: number): AgentCard {
	const t = turnBox(role, turn);
	if (t.agents) return t.agents;
	const p = panes[role];
	// A newer turn's card replaces the previous one; leave any subagent view it had open.
	for (const o of p.turns.values()) if (o.agents?.selected) selectSubagent(role, o.agents, undefined);
	const root = el("div", css.agents);
	const head = root.appendChild(el("div", css.agentsHead));
	head.append(el("span", css.agentsTitle, "Subagents"));
	const count = head.appendChild(el("span", null));
	const list = root.appendChild(el("ul", css.agentsList));
	const main = list.appendChild(el("li")).appendChild(el("button", css.agentItem));
	main.type = "button";
	main.setAttribute("aria-pressed", "true");
	main.append(el("span", css.name, "Main agent"));
	main.setAttribute("aria-keyshortcuts", SUBAGENT_SHORTCUT);
	main.title = "Ctrl+/ opens the next subagent, Ctrl+Shift+/ the previous one";
	const view = el("div", css.agentView);
	const bar = view.appendChild(el("div", css.agentsDetailBar));
	const back = bar.appendChild(el("button", `${ui.ghost} ${css.agentsBack}`, "\u2190 Main agent"));
	back.type = "button";
	const title = bar.appendChild(el("span", css.agentsDetailTitle));
	const stop = stopControls(role);
	bar.append(stop.root);
	const card: AgentCard = { list, count, main, view, title, stop };
	main.addEventListener("click", () => {
		selectSubagent(role, card, undefined);
	});
	back.addEventListener("click", () => selectSubagent(role, card, undefined));
	setRoleAgents(role, enter(root));
	t.agents = card;
	return card;
}

/** A subagent's row in its turn's sidebar list: a top-level one in the card's list (or its group), a nested one
 *  indented under its parent's row. */
function dockItem(role: Role, turn: number, e: ToolEvent, parent?: Subagent): { card: AgentCard; item: HTMLButtonElement; group?: string } {
	const card = parent?.card ?? agentCard(role, turn);
	const row = enter(el("li"), css.spawn);
	const group = parent ? undefined : agentGroup({ type: subagentTypeOf(e), name: e.name, summary: e.summary });
	// A row's <li> holds its button and, after it, the list of its nested rows.
	if (parent) (parent.item.nextElementSibling ?? parent.item.parentElement!.appendChild(el("ul", `${css.agentsList} ${css.agentsNested}`))).append(row);
	else agentRowList(card, group, row);
	const item = row.appendChild(el("button", css.agentItem));
	item.type = "button";
	item.append(el("span", css.mark), el("span", css.name), el("span", css.summary), el("span", css.agentStatus), el("span", css.modelLabel));
	return { card, item, group };
}

/** Put a subagent's row into its group's list (making the group, under its heading, the first time), or ungrouped
 *  into the card's own list after "Main agent" and any ungrouped rows, ahead of every group. */
function agentRowList(card: AgentCard, group: string | undefined, row: HTMLElement) {
	if (!group) {
		card.list.insertBefore(row, card.list.querySelector(`:scope > .${css.agentGroup}`));
		return;
	}
	card.groups ??= new Map();
	let list = card.groups.get(group);
	if (!list) {
		const li = card.list.appendChild(el("li", css.agentGroup));
		li.append(el("div", css.agentGroupHead, group));
		list = li.appendChild(el("ul", css.agentsList));
		list.setAttribute("aria-label", group);
		card.groups.set(group, list);
	}
	list.append(row);
}

/** The card a role's sidebar slot holds (the latest turn's; a replaced one is no longer in a slot), if any. */
function sidebarCard(role: Role): AgentCard | undefined {
	const p = panes[role];
	if (!p) return undefined;
	for (const t of p.turns.values()) if (t.agents?.list.parentElement?.parentElement) return t.agents;
	return undefined;
}

/**
 * Open the next (1) or previous (-1) entry in a sidebar subagent list, "Main agent" included, wrapping around; the
 * subagent hotkey (subagentKeys.ts). The list is the one of the agent holding the focus (in its pane or its list), else
 * of a pane showing a subagent, else the primary agent's, else any. `before` runs once there is one. Returns whether
 * there was.
 */
export function stepSubagent(dir: 1 | -1, before?: () => void): boolean {
	const entries = paneRoles().flatMap((role) => {
		const card = sidebarCard(role);
		return card ? [{ role, card }] : [];
	});
	const focus = document.activeElement;
	const picked =
		entries.find(({ role, card }) => panes[role]!.root.contains(focus) || card.list.contains(focus)) ??
		entries.find(({ role }) => panes[role]!.viewing) ??
		entries.find(({ role }) => role === primaryRole()) ??
		entries[0];
	if (!picked) return false;
	const { role, card } = picked;
	before?.();
	unfoldAgents();
	const items = [...card.list.querySelectorAll<HTMLButtonElement>(`.${css.agentItem}`)];
	const at = items.indexOf(card.selected?.item ?? card.main);
	const next = items[(at + dir + items.length) % items.length]!;
	const sub = next === card.main ? undefined : [...panes[role]!.subagents.values()].find((x) => x.item === next);
	selectSubagent(role, card, sub);
	next.scrollIntoView({ block: "nearest" });
	return true;
}

/** Show one subagent's window in the pane log in place of the main transcript, or (undefined) go back to it. */
function selectSubagent(role: Role, card: AgentCard, sub: Subagent | undefined) {
	const p = panes[role];
	const prev = card.selected;
	if (prev === sub) return;
	const here = { top: p.log.scrollTop, stick: p.stick };
	if (!prev) card.mainScroll = here;
	else {
		prev.viewScroll = here;
		// The window goes back into its inline block.
		prev.root.append(prev.box);
	}
	card.selected = sub;
	viewSubagent(role, sub);
	for (const b of card.list.querySelectorAll<HTMLElement>(`.${css.agentItem}`)) b.setAttribute("aria-pressed", String(b === (sub ? sub.item : card.main)));
	if (sub) {
		card.view.replaceChildren(card.view.firstElementChild!, sub.box);
		syncSubagentTitle(sub);
		p.log.append(card.view);
		p.log.dataset.view = "subagent";
	} else {
		card.view.remove();
		delete p.log.dataset.view;
	}
	const m = sub ? sub.viewScroll : card.mainScroll;
	p.stick = m?.stick ?? true;
	p.log.scrollTop = p.stick ? p.log.scrollHeight : (m?.top ?? 0);
	touched();
}

/** Show a subagent's "Model \u00b7 effort" in its block heading, sidebar row and title bar, and in their tooltips. */
function syncModelLabel(sub: Subagent) {
	const text = modelEffortLabel(sub);
	const head = sub.root.querySelector<HTMLElement>(":scope > summary")!;
	for (const l of [head, sub.item, sub.card.selected === sub ? sub.card.title : null]) {
		const label = l?.querySelector(`:scope > .${css.modelLabel}`);
		if (label) label.textContent = text;
	}
	sub.item.title = head.title = `${sub.name}: ${sub.summary}${text ? ` (${text})` : ""}`;
}

/** A subagent's own context use, model and effort; refreshes the composer bar if it is being viewed. */
function subagentContext(role: Role, parentId: string, ctx: Extract<AgentEvent, { type: "context" }>) {
	const p = panes[role];
	const sub = p.subagents.get(parentId);
	if (!sub) return;
	sub.ctx = ctx;
	if (ctx.model) sub.model = ctx.model;
	if (ctx.effort) sub.effort = ctx.effort;
	syncModelLabel(sub);
	if (p.viewing === sub) viewSubagent(role, sub);
}

function syncSubagentTitle(sub: Subagent) {
	if (sub.card.selected !== sub) return;
	sub.card.title.replaceChildren(el("span", css.name, sub.name), el("span", css.modelLabel, modelEffortLabel(sub)), el("span", css.summary, sub.summary));
	sub.card.stop.show(sub.task, sub.summary || sub.name || "subagent");
}

/** Refresh a subagent's sidebar row and its list's count. */
function syncDockItem(role: Role, sub: Subagent, status: string) {
	const { item, card } = sub;
	item.querySelector(`.${css.name}`)!.textContent = sub.name;
	item.querySelector(`.${css.summary}`)!.textContent = sub.summary;
	item.querySelector(`.${css.agentStatus}`)!.textContent = sub.status;
	setStatus(item, status);
	syncSubagentTitle(sub);
	syncCount(role, card);
}

/** Refresh a sidebar list's count of its subagents and how many still run. */
function syncCount(role: Role, card: AgentCard) {
	const subs = [...panes[role].subagents.values()].filter((x) => x.card === card);
	const running = subs.filter((x) => x.status === "running").length;
	card.count.textContent = `${subs.length} \u00b7 ${running ? `${running} running` : "all finished"}`;
}

function setReportPreview(sub: Subagent, text: string) {
	const s = text.replace(/[#*_`>]+/g, "").replace(/\s+/g, " ").trim();
	sub.root.querySelector(`:scope > summary .${css.reportPreview}`)!.textContent = s.length > REPORT_PREVIEW_CHARS ? `${s.slice(0, REPORT_PREVIEW_CHARS - 1)}\u2026` : s;
}

function subagentCall(role: Role, turn: number, e: ToolEvent) {
	const sub = panes[role].subagents.get(e.id) ?? subagentBlock(role, turn, e);
	if (e.summary) sub.summary = e.summary;
	if (e.agentId) sub.agentId = e.agentId;
	const prompt = e.input && typeof e.input === "object" ? (e.input as Record<string, unknown>).prompt : undefined;
	if (typeof prompt === "string" && prompt.trim() && !sub.box.querySelector(`[id="task-${role}-${e.id}"]`)) {
		// The task the parent gave it: the subagent's first message, from its parent rather than the user.
		const d = messageCard(`task-${role}-${e.id}`, "Task", `from ${cap(role)}`, `Task ${cap(role)} gave this subagent`, prompt);
		d.open = false;
		sub.box.prepend(d);
	}
	sub.name = e.name.replace(/^(Agent|Task)\((.*)\)$/, "$2");
	if (e.model) sub.model = e.model;
	if (e.effort) sub.effort = e.effort;
	if (e.status === "failed" && e.output) placeIn(sub, el("div", css.error, e.output));
	if (e.status === "completed" && e.output?.trim()) subagentReport(role, e.id, sub, e.output);
	setSubagentStatus(role, sub, e.status);
	return sub;
}

/** Show a subagent's status ("started" reads as running) in its block heading and sidebar row. */
function setSubagentStatus(role: Role, sub: Subagent, status: "started" | "completed" | "failed" | "stopped") {
	sub.status = status === "started" ? "running" : status;
	const head = sub.root.querySelector(":scope > summary")! as HTMLElement;
	head.querySelector(`.${css.name}`)!.textContent = sub.name;
	head.querySelector(`.${css.summary}`)!.textContent = sub.summary;
	head.querySelector(`.${css.agentStatus}`)!.textContent = sub.status;
	setStatus(sub.root, status);
	syncDockItem(role, sub, status);
	syncModelLabel(sub);
	touched();
}

/** A finished subagent that works again (messaged, or continued) is running until it reports again, and is listed
 *  with the turn it works in. */
function resumeSubagent(role: Role, turn: number, sub: Subagent | undefined) {
	if (!sub) return;
	adoptSubagent(role, turn, sub);
	if (sub.status !== "running") setSubagentStatus(role, sub, "started");
}

/** Move an earlier turn's subagent that the latest turn uses again (messages, or resumes) into that turn's sidebar
 *  list, under the same group, with its nested rows; the sidebar shows only the latest turn's list, so it would
 *  otherwise drop out of sight once that turn launches a subagent of its own. Its block stays where it was launched. */
function adoptSubagent(role: Role, turn: number, sub: Subagent) {
	const p = panes[role];
	// Called for each of a subagent's events: already in this turn's list is the common case.
	if (sub.card === p.turns.get(turn)?.agents) return;
	if (turn < Math.max(...p.turns.keys())) return;
	let top = sub;
	while (top.parent) top = top.parent;
	const old = top.card;
	const row = top.item.parentElement!;
	// A new card closes the old one's open subagent view; one of the moved subagents' is reopened from the new card.
	const viewing = old.selected && row.contains(old.selected.item) ? old.selected : undefined;
	const card = agentCard(role, turn);
	if (old === card) return;
	if (viewing && old.selected === viewing) selectSubagent(role, old, undefined);
	agentRowList(card, top.group, row);
	for (const x of p.subagents.values()) if (row.contains(x.item)) x.card = card;
	syncCount(role, old);
	syncCount(role, card);
	if (viewing) selectSubagent(role, card, viewing);
}

/** A background task event about a subagent: a backgrounded one, or one messaged again (whose task reports under the
 *  SendMessage call). Its end settles the block; while it runs the subagent's own activity shows it working. */
function subagentTask(role: Role, sub: Subagent, task: Extract<AgentEvent, { type: "task" }>) {
	const running = task.status === "running";
	// The same task still running keeps its stop controls' state; a new one (or the id reused by a messaged-again
	// subagent after its last task ended) starts afresh.
	if (sub.task?.id === task.id && sub.task.running) sub.task.running = running;
	else sub.task = { id: task.id, running };
	if (task.status === "running") return syncSubagentTitle(sub); // a late progress event must not reopen a finished block
	if (task.status === "completed" && task.output?.trim()) subagentReport(role, sub.id, sub, task.output);
	const err = task.status === "failed" ? task.summary?.trim() : undefined;
	if (err && sub.box.lastElementChild?.textContent !== err) placeIn(sub, el("div", css.error, err));
	setSubagentStatus(role, sub, task.status);
}

/** A subagent task that has no subagent block yet (its Agent call was not seen) gets one, so it is listed in the
 *  sidebar rather than the task strip. Keyed by the task's tool call, so that call's own later events find it, unless
 *  that call is already a plain tool row (a nested Agent call whose parent subagent was unknown), then by the task's id.
 *  Only a task that names its call: one without (reported from the live task set before its task_started, or with no
 *  Agent call at all) may be a subagent whose block exists but whose agent id is not known yet, so it goes to the task
 *  strip until a later event places it. Other kinds of task: undefined. */
function taskSubagent(role: Role, turn: number, task: Extract<AgentEvent, { type: "task" }>): Subagent | undefined {
	if (task.kind !== "local_agent" || !task.toolId) return;
	const id = panes[role].tools.has(task.toolId) ? task.id : task.toolId;
	return subagentCall(role, turn, { type: "tool", id, name: task.subagentType ? `Agent(${task.subagentType})` : "Agent", summary: task.description, status: "started", parentId: task.parentId, subagentType: task.subagentType, agentId: task.id });
}

/** The turn ended: a subagent (or tool call) still running got no result, so it was stopped with the turn. */
function stopRunning(role: Role) {
	const p = panes[role];
	for (const sub of p.subagents.values()) {
		if (sub.task) sub.task.running = false;
		if (sub.status === "running") setSubagentStatus(role, sub, "stopped");
		else syncSubagentTitle(sub);
	}
	const groups = new Set<HTMLElement>();
	for (const d of p.tools.values()) {
		if (d.row.dataset.status !== "started") continue;
		setStatus(d.row, "stopped");
		d.endedAt = replaying ? undefined : Date.now();
		syncTime(d);
		syncCountdown(d);
		for (const g of groupsOf(d.row)) groups.add(g);
	}
	for (const g of groups) syncGroup(g);
	stopCustomCalls(p.custom, replaying);
}

/** A subagent's final result (its Agent/Task call's output), at the bottom of its window unless it already handed back a report. */
function subagentReport(role: Role, id: string, sub: Subagent, output: string) {
	setReportPreview(sub, output);
	// Skip a report already shown (its hand-back, or this same result replayed); a resumed subagent's later reports are new.
	const shown = [...sub.box.querySelectorAll<HTMLElement>(`[id^="handback-${role}-"] > .${css.text}, [id^="subreport-${role}-${id}"] > .${css.text}`)];
	if (shown.some((b) => streamedText(b).trim() === output.trim())) return;
	placeIn(sub, replyMessage(`subreport-${role}-${id}-${shown.length}`, output));
}

/** A subagent's final report, as its last reply in its own window: agent prose with Copy, like any reply. */
function replyMessage(id: string, text: string): HTMLElement {
	const node = el("div", `${css.msg} ${css.reply}`);
	node.id = id;
	// Revealed like the main agent's streamed replies (shown at once when replaying history).
	streamText(node.appendChild(el("div", css.text)), text, replaying, false, noSuggestions);
	node.append(msgActions(() => text));
	return enter(node);
}

/** Hover actions under a message: Copy (its raw markdown; left out without text) and, for the user's messages, Retry and Edit (in place; a chat message's edit can also change the model and effort). */
function msgActions(
	text: (() => string) | undefined,
	onEdit?: (edit: HTMLButtonElement) => void,
	onRetry?: (retry: HTMLButtonElement, ev: MouseEvent) => void,
): HTMLElement {
	const bar = el("div", css.msgActions);
	if (text) bar.append(copyButton(css.msgAction!, "Copy message", text));
	if (onRetry) {
		const retry = bar.appendChild(el("button", css.msgAction));
		retry.type = "button";
		retry.title = "Retry: take back the reply and send this message again";
		retry.setAttribute("aria-label", "Retry message");
		retry.dataset.retry = "";
		retry.append(icon({ d: "M2.5 8a5.5 5.5 0 1 0 1.6-3.9M3.5 1.5v3h3" }));
		retry.addEventListener("click", (ev) => onRetry(retry, ev));
	}
	if (onEdit) {
		const edit = bar.appendChild(el("button", css.msgAction));
		edit.type = "button";
		edit.title = "Edit and resend";
		edit.setAttribute("aria-label", "Edit message");
		edit.append(icon("edit"));
		edit.addEventListener("click", () => onEdit(edit));
	}
	return bar;
}

/** Put something in a subagent's window, ending the text block being streamed there. */
function placeIn(sub: Subagent, node: Element) {
	sub.box.append(node);
	sub.block = null;
	touched();
}

/** A message between agents: an open card with the body as markdown and the other party as a label. */
function messageCard(id: string, title: string, who: string, tooltip: string, body: string): HTMLDetailsElement {
	const d = reportCard(id, `${css.handback} ${css.message}`, title, who, tooltip, body || "(empty message)");
	d.querySelector(`:scope > summary .${css.mark}`)!.replaceChildren(icon("send"));
	return d;
}

/** Where a message goes: a subagent's log, or the pane's turn (main agent). */
function placeCard(role: Role, turn: number, sub: Subagent | undefined, d: HTMLElement) {
	if (sub) placeIn(sub, d);
	else {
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
	// Its task (if the recipient works again in the background) reports under this call.
	if (target) panes[role].messaged.set(e.id, target);
	resumeSubagent(role, turn, target);
	const out = messageCard(`msg-out-${role}-${e.id}`, "Message", `to ${toName}`, `Message from ${fromName} to ${e.to}`, e.text);
	if (target) linkToSubagent(role, out, target);
	placeCard(role, turn, from, out);
	if (target || toMain) placeCard(role, turn, target, messageCard(`msg-in-${role}-${e.id}`, "Message", `from ${fromName}`, `Message from ${fromName}`, e.text));
}

/** Make a message card's recipient label open that subagent's view. */
function linkToSubagent(role: Role, d: HTMLDetailsElement, sub: Subagent) {
	const name = d.querySelector<HTMLElement>(`:scope > summary .${css.name}`)!;
	const link = el("button", `${css.name} ${css.msgTo}`, name.textContent ?? "");
	link.type = "button";
	link.title = `Open ${sub.name}`;
	link.addEventListener("click", (ev) => {
		ev.preventDefault(); // don't toggle the card
		selectSubagent(role, sub.card, sub);
	});
	name.replaceWith(link);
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
	groupHead(head, el("span", css.name, summary));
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

/** A group's or summary's header line: icon stack, label, call count, failed count, total duration. */
function groupHead(head: HTMLElement, label: HTMLElement) {
	head.append(el("span", css.stack), label, el("span", css.count), el("span", css.failN), el("span", css.gdur));
}

/** A group's or summary's call count, combined status, icons and duration (subagent calls not counted). */
function syncGroup(box: HTMLElement) {
	const rows = [...box.querySelectorAll<HTMLElement>(`.${css.tool}`)].filter((r) => !r.parentElement?.classList.contains(css.subtools));
	const has = (s: string) => rows.some((r) => r.dataset.status === s);
	const status = has("failed") ? "failed" : has("started") ? "running" : has("stopped") ? "stopped" : "completed";
	const count = box.querySelector(`:scope > summary .${css.count}`)!;
	// A run of reads shows "Read 3 files"; the paths are on each row and in the tooltip.
	if (box.dataset.read !== undefined) {
		count.textContent = `${rows.length} file${rows.length === 1 ? "" : "s"}`;
		count.parentElement!.title = rows.map((r) => r.querySelector(`:scope > summary .${css.summary}`)?.textContent ?? "").filter(Boolean).join("\n");
	} else count.textContent = `· ${rows.length} call${rows.length === 1 ? "" : "s"}`;
	const data = rows.map((r) => rowData.get(r)).filter((x): x is ToolData => !!x);
	const isRunning = has("started");
	if (isRunning) box.dataset.running = "";
	else delete box.dataset.running;
	const failed = rows.filter((r) => r.dataset.status === "failed").length;
	box.querySelector(`:scope > summary .${css.failN}`)!.textContent = failed && !isRunning ? `· ${failed} failed` : "";
	let total: string | undefined;
	if (isRunning) {
		const starts = data.filter((d) => d.row.dataset.status === "started" && d.startedAt !== undefined).map((d) => d.startedAt!);
		if (starts.length && !replaying) total = formatDuration(Date.now() - Math.min(...starts), true);
	} else if (data.length && data.every((d) => d.startedAt !== undefined && d.endedAt !== undefined)) total = formatDuration(data.reduce((n, d) => n + (d.endedAt! - d.startedAt!), 0), false);
	box.querySelector(`:scope > summary .${css.gdur}`)!.textContent = total ? `· ${total}` : "";
	// The last few distinct tools, oldest first.
	const names: string[] = [];
	for (let i = rows.length - 1; i >= 0 && names.length < 3; i--) {
		const n = rows[i]!.dataset.tool;
		if (n && !names.includes(n)) names.push(n);
	}
	names.reverse();
	const stack = box.querySelector<HTMLElement>(`:scope > summary .${css.stack}`)!;
	if (stack.dataset.key !== names.join("\n")) {
		stack.dataset.key = names.join("\n");
		stack.replaceChildren(...names.map((n) => {
			const tile = el("span", css.tile);
			tile.append(toolIcon(n));
			return tile;
		}));
	}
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
		t.box.append(row);
		t.group = { name, first: row };
	} else {
		if (!g.list) {
			const box = el("details", css.toolGroup);
			box.open = true;
			const summary = box.appendChild(enter(el("summary")));
			groupHead(summary, el("span", css.name, isReadTool(name) ? "Read" : name));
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


/** Set a tool row's or group's status and its check, cross, stopped or spinner mark. */
function setStatus(row: HTMLElement, status: string) {
	// Same status again (a progress update): keep the mark, so its spinner or draw-in doesn't restart.
	if (row.dataset.status === status) return;
	row.dataset.status = status;
	if (row.classList.contains(css.toolGroup) || row.classList.contains(css.toolSummary)) return;
	if (row.classList.contains(css.tool)) {
		row.querySelector(`:scope > summary .${css.mark}`)!.replaceChildren(statusMark(status, replaying));
		row.querySelector(`:scope > summary .${css.stateText}`)!.textContent = status === "failed" ? "Failed" : status === "stopped" ? "Stopped" : "";
		return;
	}
	row.querySelector(`:scope > summary .${css.mark}, :scope > .${css.mark}`)!.replaceChildren(status === "failed" ? icon("cross") : status === "completed" ? icon("check") : status === "stopped" ? icon(STOPPED_MARK) : spinner());
}

const SHOWN_TYPES = new Set<string>(IMAGE_TYPES);

/** One thumbnail button; clicking it opens the image full size (the viewer is loaded on first use). */
function thumb(src: string, alt: string, size?: { width?: number; height?: number }): HTMLButtonElement {
	const button = el("button", css.image);
	button.type = "button";
	button.title = "View full size";
	const im = button.appendChild(el("img"));
	im.alt = alt;
	im.decoding = "async";
	if (size?.width && size.height) {
		// Known size: frame it now so loading later shifts nothing, and let offscreen ones wait until scrolled to.
		im.style.setProperty("--ar", String(size.width / size.height));
		button.classList.add(css.sized);
		im.loading = "lazy";
	}
	// After loading/decoding: WebKit may start an eager load as soon as src is set.
	im.src = src;
	im.addEventListener("load", () => {
		// Size the frame from the image's own aspect ratio so the border hugs the picture.
		if (im.naturalWidth && im.naturalHeight) {
			im.style.setProperty("--ar", String(im.naturalWidth / im.naturalHeight));
			button.classList.add(css.sized);
		}
		touched();
	}, { once: true });
	button.addEventListener("click", () => void import("./lightbox.ts").then((m) => m.openImage(src, alt)));
	return button;
}

type Shot = { mimeType: string; data: string; ref?: string; width?: number; height?: number };

/** An image's source: the server's URL when it came by reference (replayed history), else its inline data. */
const shotSrc = (i: Shot) => (i.ref ? eventImageUrl(i.ref) : `data:${i.mimeType};base64,${i.data}`);

/** Image thumbnails from inline data or references. */
function imageThumbs(images: Shot[], cls: string, label: string): HTMLElement {
	const box = el("div", cls);
	images.forEach((img, i) => {
		if (!SHOWN_TYPES.has(img.mimeType)) return;
		const t = box.appendChild(thumb(shotSrc(img), images.length > 1 ? `${label} ${i + 1}` : label, img));
		t.dataset.idx = String(i); // its place in the message, for removing it while editing
	});
	return box;
}

/** Show (or replace) a tool call's inline image preview, right after its row. A preview that fails to load is removed. */
function toolPreview(d: ToolData, src: string, alt: string, size?: { width?: number; height?: number }) {
	const box = el("div", `${css.images} ${css.toolPreview}`);
	const button = box.appendChild(thumb(src, alt, size));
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
	if (tool) return toolPreview(tool, shotSrc(a), `Image from ${tool.name}`, a);
	const box = imageThumbs([a], css.images, "Image from the agent");
	const sub = a.parentId ? p.subagents.get(a.parentId) : undefined;
	if (sub) placeIn(sub, box);
	else {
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

/**
 * Edit a user message in place of its bubble (an attachment-only message has none: the form goes above its actions). A chat message the server can rewind to (mid) is replaced: the server
 * drops it and everything after it, rewinds the agent and sends the new text (see rewindPane). Any other message
 * (steers, answers, older history) is resent as a new message, routed as the composer would (text only). Cancel or
 * Escape puts the bubble back. The composer's draft is left alone.
 * A message with a mid also gets a remove button on each of its images and files (found in `rewind`, marked with
 * their index in the message): removed ones are hidden and sent as `drop`; closing the editor brings them all back
 * (a successful edit replaces the message anyway). Without text, the message needs an attachment left.
 */
function editInline(role: Role, text: string, bubble: HTMLElement | undefined, actions: HTMLElement, edit: HTMLButtonElement, rewind?: { mid: string; images?: HTMLElement; files?: HTMLElement; count: number }) {
	if (actions.hidden) return; // already being edited
	const mid = rewind?.mid;
	const form = el("form", css.userEdit);
	const input = form.appendChild(el("textarea"));
	input.rows = 1;
	input.value = text;
	input.setAttribute("aria-label", "Edit message");
	input.title = "Enter to send, Shift+Enter or Option+Enter for a new line, Escape to cancel";
	// A rewindable message can also switch the role's model and effort (applied after the rewind).
	const settings = mid ? editSettings(role) : undefined;
	if (settings) form.append(settings.root);
	const bar = form.appendChild(el("div", css.userEditBar));
	const cancel = bar.appendChild(el("button", ui.ghost, "Cancel"));
	cancel.type = "button";
	const ok = bar.appendChild(el("button", ui.primary, "Send"));
	ok.type = "submit";
	// Send is off whenever the composer's is (offline); renderPanes keeps it in step.
	ok.dataset.editSend = "";
	ok.disabled = !!panes[role]?.send.disabled;
	const dropped = { images: new Set<number>(), files: new Set<number>() };
	const undo: (() => void)[] = [];
	const left = () => (rewind?.count ?? 0) - dropped.images.size - dropped.files.size;
	if (rewind) {
		for (const [kind, box] of [["images", rewind.images], ["files", rewind.files]] as const) {
			if (!box) continue;
			for (const item of box.querySelectorAll<HTMLElement>("[data-idx]")) {
				// An image thumb is a button, which can't hold another: wrap it. A file chip holds the button itself.
				const host = kind === "images" ? el("span", css.removable) : item;
				if (kind === "files") item.classList.add(css.removable);
				else {
					item.replaceWith(host);
					host.append(item);
				}
				const name = kind === "files" ? item.querySelector(`.${css.userFileName}`)?.textContent || "file" : item.querySelector("img")?.alt || "image";
				const x = host.appendChild(el("button", css.removeAttachment));
				x.type = "button";
				x.setAttribute("aria-label", `Remove ${name}`);
				x.title = "Remove";
				x.append(icon("cross"));
				x.addEventListener("click", () => {
					dropped[kind].add(Number(item.dataset.idx));
					host.hidden = true;
					autoFocus(input);
				});
				undo.push(() => {
					host.hidden = false;
					x.remove();
					if (kind === "files") item.classList.remove(css.removable);
					else host.replaceWith(item);
				});
			}
		}
	}
	const close = (refocus: boolean) => {
		for (const u of undo) u();
		if (bubble) form.replaceWith(bubble);
		else form.remove();
		actions.hidden = false;
		if (refocus) edit.focus();
	};
	cancel.addEventListener("click", () => close(true));
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const t = input.value.trim();
		if (!t && (!mid || left() <= 0)) return;
		if (!mid) {
			if (sendMessage(role, t)) close(false);
			return;
		}
		if (ok.disabled) return;
		// Rewinding under a running turn would race the agent still writing to its conversation.
		if (store.state?.busy) return flash("Stop the running turn before editing a message.");
		const drop = { ...(dropped.images.size && { images: [...dropped.images] }), ...(dropped.files.size && { files: [...dropped.files] }) };
		// Text typed in the model field without picking a row counts as the choice.
		const change = settings?.value();
		if (t === text && !dropped.images.size && !dropped.files.size && !change) return close(true);
		send({ type: "edit", role, mid, text: t, ...(Object.keys(drop).length && { drop }), ...change });
		close(false);
	});
	// Escape cancels.
	form.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape" || ev.isComposing) return;
		ev.preventDefault();
		close(true);
	});
	input.addEventListener("keydown", (ev) => {
		if (ev.key !== "Enter" || ev.shiftKey || ev.isComposing) return;
		ev.preventDefault();
		if (ev.altKey) input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
		else form.requestSubmit();
	});
	if (bubble) bubble.replaceWith(form);
	else actions.before(form);
	actions.hidden = true;
	input.focus();
	input.setSelectionRange(input.value.length, input.value.length);
}

/**
 * Retry a chat message the server can rewind to: the same edit as an unchanged Edit and Send (the agent goes back to
 * just before the message, which is sent again with its attachments). When later messages may go with the reply, a
 * confirm says so first (Shift+click skips it): any user message after it in its pane (chats, steers, answers,
 * reviews) or, for a message that started a loop (which also rewinds the other loop panes), any user message in
 * another pane. The button stays disabled from the click until the next state re-enables it, so a second click
 * can't send a second edit racing the first.
 */
async function retryMessage(role: Role, mid: string, text: string, loop: boolean, wrap: HTMLElement, btn: HTMLButtonElement, ev: MouseEvent) {
	if (btn.disabled) return;
	if (resendLocked(role)) return flash("Stop the running turn before retrying a message.");
	const user = `.${css.userWrap}`;
	let later = wrap.nextElementSibling;
	while (later && !later.matches(user) && !later.querySelector(user)) later = later.nextElementSibling;
	const elsewhere = loop && paneRoles().some((r) => r !== role && !!panes[r]?.log.querySelector(user));
	btn.disabled = true;
	if ((later || elsewhere) && !ev.shiftKey) {
		const yes = await confirmDialog({ title: "Retry this message?", body: "The messages and replies after it will be removed.", confirmLabel: "Retry" });
		// The page may have moved on (another session, a rewind, a turn started) while asking.
		if (!yes || !wrap.isConnected || resendLocked(role)) {
			btn.disabled = resendLocked(role);
			return;
		}
	}
	if (!send({ type: "edit", role, mid, text })) btn.disabled = resendLocked(role);
}

/** Non-primary roles (the reviewer) the user just answered: their reply to the answers gets a "Send to builder" button. */
const answered = new Set<Role>();
/** Each pending permission card's turn, if that turn was open when it asked; a turn leaves `openTurns` at its
 *  turn-end. Weak, so a card cleared or rewound away (or left behind by a session switch) lets its turn go. */
const permTurns = new WeakMap<Element, Turn>();
const openTurns = new WeakSet<Turn>();

/** Puts a card at the end of a turn and ends the turn's current text, thinking or tool run, so the turn's later
 *  output follows the card rather than growing the block above it. */
function insertInTurn(t: Turn, node: Element) {
	t.box.append(node);
	endThinking(t);
	t.block = null;
	t.kind = null;
	touched();
}

/** Under a reviewer's reply to the user's answers: forward that reply to the primary role (the builder). */
function forwardButton(role: Role, reply: string): HTMLElement {
	const primary = primaryRole()!;
	const bar = el("div", css.permActions);
	const btn = bar.appendChild(el("button", ui.ghost, `Send to ${lowerLabel(primary)}`));
	btn.type = "button";
	btn.title = `Send the ${lowerLabel(role)}'s reply to the ${lowerLabel(primary)}`;
	btn.onclick = () => {
		const text = `The ${lowerLabel(role)} reviewed your work and, after I answered its questions, sent the instructions below. It cannot edit files, so acting on them is up to you.\n\n<instructions>\n${reply}\n</instructions>`;
		if (!sendMessage(primary, text)) return flash("Can't send right now.");
		bar.replaceChildren(el("span", css.allowed, `Sent to ${lowerLabel(primary)}`));
	};
	return bar;
}

/** The "Outstanding questions" block: see outstanding.ts. */
function outstandingBlock(role: Role, qs: OutstandingQuestion[], id?: string): HTMLElement {
	return outstandingQuestions(role, qs, id, {
		sendAnswers: sendMessage,
		resolve: (ok) => !!id && send({ type: "resolveOutstanding", role, id, answered: ok }),
		flash,
	});
}

/** Chips naming the files attached to a user message (the full path in the tooltip). */
function fileChips(files: FileRef[]): HTMLElement {
	const box = el("div", css.userFiles);
	files.forEach((f, i) => {
		const chip = box.appendChild(el("span", css.userFile));
		chip.dataset.idx = String(i);
		chip.title = `${f.path} (${formatBytes(f.size)})`;
		chip.append(icon("file"), el("span", css.userFileName, f.name), el("span", css.userFileSize, formatBytes(f.size)));
	});
	return box;
}

/** A quiet time label for an event, or undefined when it has no timestamp. */
function timeLabel(ts: number | undefined): HTMLElement | undefined {
	const when = eventTime(ts);
	if (!when) return undefined;
	const t = el("span", css.time, when.text);
	t.title = when.full;
	return t;
}

/** The agent's own scheduled prompt, as a quiet, non-editable note: a header, the prompt and the reason. */
function wakeupMessage(e: Extract<UserEvent, { source: "wakeup" }>): HTMLElement {
	const wrap = el("div", `${css.wakeupNote} ${css.msg}`);
	const head = wrap.appendChild(el("div", css.wakeupHead, "\u23F0 Scheduled wakeup"));
	const when = timeLabel(e.ts);
	if (when) head.append(when);
	wrap.append(el("div", css.wakeupPrompt, e.text.trim() === LOOP_SENTINEL ? "Continue the loop" : e.text));
	if (e.reason) wrap.append(el("div", css.wakeupReason, e.reason));
	return wrap;
}

/** A message another session sent after the user approved it, as a quiet, non-editable note: a header, then the text. */
function peerMessage(e: Extract<UserEvent, { source: "peer" }>): HTMLElement {
	const wrap = el("div", `${css.wakeupNote} ${css.peerNote} ${css.msg}`);
	const head = wrap.appendChild(el("div", css.wakeupHead, `\u2709 Message from ${e.from.label}`));
	const when = timeLabel(e.ts);
	if (when) head.append(when);
	const body = wrap.appendChild(el("div", css.peerText));
	renderRich(body, e.text);
	return wrap;
}

function userMessage(e: UserEvent): HTMLElement {
	if (e.source === "wakeup") return wakeupMessage(e);
	if (e.source === "peer") return peerMessage(e);
	const shots = "images" in e ? e.images : undefined;
	const images = shots?.length ? imageThumbs(shots, css.userImages, "Attached image") : undefined;
	const refs = "files" in e ? e.files : undefined;
	// The bubble, with images above it, Copy/Edit actions under it and, for a steer, a quiet status line.
	const wrap = el("div", `${css.userWrap} ${css.msg}`);
	// Read by the message rail (messageRail.ts) to label the message by who it is from.
	wrap.dataset.source = e.source;
	const mid = e.source === "chat" ? e.mid : undefined;
	if (images) wrap.append(images);
	const files = refs?.length ? fileChips(refs) : undefined;
	if (files) wrap.append(files);
	let foot: HTMLElement | undefined;
	if (e.text || mid) {
		// A message with a mid stays editable without text (attachments only); Copy needs text.
		const bubble = e.text ? userBubble(e.text) : undefined;
		const rewind = mid ? { mid, images, files, count: (shots?.length ?? 0) + (refs?.length ?? 0) } : undefined;
		// A review's instructions and another session's message are not editable: an edit would send a plain chat.
		const onEdit = e.source === "review" || (e.source === "steer" && e.from) ? undefined : (edit: HTMLButtonElement) => editInline(e.role, e.text, bubble, actions, edit, rewind);
		const loop = e.source === "chat" && !!e.loop;
		const retry = mid ? (btn: HTMLButtonElement, ev: MouseEvent) => void retryMessage(e.role, mid, e.text, loop, wrap, btn, ev) : undefined;
		const actions = msgActions(e.text ? () => e.text : undefined, onEdit, retry);
		for (const btn of actions.querySelectorAll<HTMLButtonElement>("[data-retry]")) btn.disabled = resendLocked(e.role);
		const when = timeLabel(e.ts);
		if (when) actions.append(when);
		if (bubble) wrap.append(bubble);
		foot = actions;
	} else {
		// Neither text nor a mid to rewind to: no actions row, so the time stands alone under the attachments.
		foot = timeLabel(e.ts);
	}
	if (mid) wrap.dataset.mid = mid;
	if (e.source === "steer") steerStatus(wrap, e);
	// Last, so a steer's status line sits right under the bubble (the actions only show on hover).
	if (foot) wrap.append(foot);
	return wrap;
}

/** A steer's id, its "To … via …" line for a subagent and, under the bubble, its status line. */
function steerStatus(wrap: HTMLElement, e: Extract<UserEvent, { source: "steer" }>) {
	wrap.id = `steer-${e.role}-${e.id}`;
	if (e.to) {
		// Shown in the subagent's window; the main agent passes it on, so say so.
		wrap.dataset.to = e.to.id;
		const via = roleLabel(e.role);
		wrap.insertBefore(el("div", css.steerMeta, `To ${e.to.name} via ${via}`), wrap.firstChild);
	}
	// Another session's message that arrived while this one was busy.
	if (e.from) wrap.insertBefore(el("div", css.steerMeta, `\u2709 From ${e.from.label}`), wrap.firstChild);
	if (!e.queued && e.tracked) {
		// Taken mid-turn but not yet received by the model: it can still be withdrawn. The steer-delivered / -cancelled
		// event rewrites the line, which drops the button.
		const line = wrap.appendChild(statusLine());
		line.append(el("span", null, "Sending\u2026"));
		if (e.cancellable) cancelButton(line, null, e);
	}
	if (e.queued) {
		const meta = wrap.appendChild(statusLine());
		setQueued(wrap, true);
		let host = meta;
		if (e.after) {
			// Which one shows follows the pane's in-loop class, so the label changes when a loop starts or ends.
			wrap.dataset.after = "";
			meta.append(el("span", css.afterLoop, "Queued for after the loop finishes"), el("span", css.afterTurn, "Queued for after this turn finishes"));
			// The × goes in a row beside the message's last content (its bubble, or its attachments when it has no
			// text), so a stack of them can share one status line (see the CSS). It sits outside the bubble, which
			// an inline edit swaps out, so steerDelivered and steerCancelled always find it.
			const content = [css.user, css.userFiles, css.userImages].map((c) => wrap.querySelector<HTMLElement>(`:scope > .${c}`)).find(Boolean);
			if (content) {
				host = el("div", css.afterRow);
				content.replaceWith(host);
				host.append(content);
			}
		} else {
			meta.append(el("span", null, "Queued for when this turn ends"));
			const now = meta.appendChild(el("button", css.sendNow, "Send now"));
			now.type = "button";
			now.title = "Stop the current turn and send this right away";
			now.onclick = () => {
				now.disabled = true;
				send({ type: "sendNow", role: e.role });
			};
		}
		cancelButton(host, host === meta ? null : host.firstChild, e);
	}
}

/** The × that withdraws a steer, inserted into `host` before `before` (the end when null). */
function cancelButton(host: HTMLElement, before: Node | null, e: Extract<UserEvent, { source: "steer" }>) {
	const cancel = host.insertBefore(el("button", css.cancelSteer, "\u00d7"), before);
	cancel.type = "button";
	cancel.title = "Cancel this message";
	cancel.setAttribute("aria-label", "Cancel this message");
	cancel.onclick = () => {
		cancel.disabled = true;
		send({ type: "cancelSteer", role: e.role, id: e.id });
	};
}

/** The status line under a steer's bubble, which steerDelivered and steerCancelled rewrite. */
function statusLine(): HTMLElement {
	const line = el("div", css.steerMeta);
	line.dataset.steerStatus = "";
	return line;
}

/** Put a steer where it happened: inside its turn, after the output so far (later output starts new blocks
 *  below it), or at the end of the log when it has no known turn. */
function placeSteer(role: Role, turn: number | undefined, node: HTMLElement) {
	const t = turn === undefined ? undefined : panes[role].turns.get(turn);
	if (t) {
		t.box.append(node);
		t.block = null;
		t.kind = "steer";
	} else appendToLog(panes[role].log, node);
	touched();
}

/** Glide a node from where it was (`from`, its rect before it moved) to where it is now. */
function glide(node: HTMLElement, from: DOMRect) {
	if (replaying || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	const to = node.getBoundingClientRect();
	const dx = from.left - to.left;
	const dy = from.top - to.top;
	if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
	node.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
}

function steerDelivered(role: Role, ids: string[], turn: number | undefined) {
	for (const id of ids) {
		const wrap = document.getElementById(`steer-${role}-${id}`);
		if (!wrap) continue;
		// One taken mid-turn already sits where it was sent. A queued one goes with a later turn: move it to the
		// point it was actually sent. One for a subagent stays in its window (unless that window was unknown and it
		// fell back to the main transcript).
		// A queued one waited at the foot of the log; it glides up to where it was delivered.
		if (isQueued(wrap)) {
			const from = wrap.getBoundingClientRect();
			setQueued(wrap, false);
			if (!wrap.dataset.to || !panes[role].subagents.has(wrap.dataset.to)) {
				// Moving it would replay its fade-in if that is still running.
				wrap.classList.remove(css.enter);
				placeSteer(role, turn, wrap);
				glide(wrap, from);
			}
		}
		wrap.querySelector(`:scope > .${css.afterRow} > .${css.cancelSteer}`)?.remove();
		wrap.querySelector(":scope > [data-steer-status]")?.replaceChildren(el("span", null, "Delivered"));
	}
}

function steerCancelled(role: Role, id: string, label = "Cancelled") {
	const wrap = document.getElementById(`steer-${role}-${id}`);
	if (!wrap) return;
	wrap.classList.add(css.cancelled);
	// No longer pinned at the foot of the log: it moves up above any steers still queued, and later output goes under it.
	if (isQueued(wrap)) {
		setQueued(wrap, false);
		const log = panes[role].log;
		if (wrap.parentElement === log) {
			const from = wrap.getBoundingClientRect();
			wrap.classList.remove(css.enter);
			appendToLog(log, wrap);
			glide(wrap, from);
		}
	}
	wrap.querySelector(`:scope > .${css.afterRow} > .${css.cancelSteer}`)?.remove();
	wrap.querySelector(":scope > [data-steer-status]")?.replaceChildren(el("span", null, label));
}

type SessionMessage = { to: string; text: string };
type MessageCard = HTMLElement & { message?: SessionMessage };

/** The header chip, title and quoted body of a message to another session (shared by the pending and resolved cards). */
function messageParts(m: SessionMessage, resolved = false) {
	const header = el("div", css.qHeader, `Message to ${m.to}`);
	// Resolved, the title is the message's first line: the chip already names the recipient.
	const firstLine = m.text.split("\n").find((l) => l.trim())?.trim() ?? "";
	const title = el("div", css.permTitle, resolved && firstLine ? firstLine : `Send this message to ${m.to}?`);
	const body = el("div", css.msgQuote);
	renderRich(body, m.text, { runnable: false });
	return { header, title, body };
}

/** A pending request to send a message to another session, styled like a question card. */
function messagePermissionCard(e: Extract<SessionEvent, { type: "permission" }> & { message: SessionMessage }) {
	const card = el("div", `${css.perm} ${css.question}`) as MessageCard;
	card.id = `perm-${e.id}`;
	card.message = e.message;
	const group = card.appendChild(el("div", css.qGroup));
	const { header, title, body } = messageParts(e.message);
	group.append(header, title, body);
	const actions = card.appendChild(el("div", css.permActions));
	const sendBtn = actions.appendChild(el("button", ui.primary, "Send"));
	const skip = actions.appendChild(el("button", null, "Don't send"));
	// Once a reply has gone out the buttons stay off until permission-resolved replaces the actions; offline they stay on.
	const reply = (allow: boolean) => {
		if (send({ type: "permission", id: e.id, allow })) sendBtn.disabled = skip.disabled = true;
	};
	sendBtn.onclick = () => reply(true);
	skip.onclick = () => reply(false);
	return card;
}

function permissionCard(e: Extract<SessionEvent, { type: "permission" }>) {
	if (e.message) return messagePermissionCard({ ...e, message: e.message });
	const card = el("div", css.perm);
	card.id = `perm-${e.id}`;
	const who = e.agent ? ` (${e.agent.type ?? "subagent"} ${e.agent.id})` : "";
	card.append(el("div", css.permTitle, `Allow ${e.tool}${who}?`), el("div", `${css.permSummary} ${ui.mono}`, e.summary));
	if (e.detail) {
		const more = card.appendChild(el("details", css.permDetail));
		more.append(el("summary", null, "Full input"), el("pre", `${css.permSummary} ${ui.mono}`, e.detail));
	}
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
	// Enter in an "Other" field submits the card once every question has an answer (an "Other" counts only with
	// text in its field); until then it moves focus to the first question still unanswered, or to its blank field.
	const onEnter = (ev: KeyboardEvent) => {
		if (ev.key !== "Enter" || ev.isComposing || ev.repeat) return;
		ev.preventDefault();
		const next = groups.find((g) => !g.inputs.some((i) => i.checked) || (!g.other.hidden && !g.other.value.trim()));
		if (next) (next.other.hidden ? next.inputs[0] : next.other)?.focus();
		else submit.click();
	};
	for (const g of groups) g.other.onkeydown = onEnter;
	// Once a reply has gone out, the buttons stay off until question-resolved replaces the card, so a second
	// click or Enter can't send it again. Offline, send only flashes a notice, so they stay on to retry.
	const reply = (answers?: QuestionAnswer[]) => {
		if (send({ type: "question", id: e.id, answers })) submit.disabled = dismiss.disabled = true;
	};
	submit.onclick = () =>
		reply(
			groups.map(({ inputs, other }) => {
				const selected = inputs.filter((i) => i.checked).map((i) => i.value);
				return selected.includes(OTHER_OPTION) ? { selected, other: other.value } : { selected };
			}),
		);
	dismiss.onclick = () => reply();
	(card as HTMLElement & { questions?: Question[] }).questions = e.questions;
	return card;
}

/** An edited message's rewind: remove it and everything after it from the pane, with the turns, tools and
 *  subagents (and their sidebar card) that went with them. The server then sends the new message. */
function rewindPane(p: Pane, mid: string) {
	const from = [...p.log.children].find((c) => c instanceof HTMLElement && c.dataset.mid === mid);
	if (!from) return;
	// Leave any subagent view first, so its window is back inside the transcript before it goes.
	for (const t of p.turns.values()) if (t.agents?.selected) selectSubagent(p.role, t.agents, undefined);
	// The pinned foot (setPaneFoot) stays attached, so a focused input in it keeps its focus.
	for (let n = from.nextSibling; n; ) {
		const next = n.nextSibling;
		if (!(n instanceof Element && isFoot(n))) n.remove();
		n = next;
	}
	from.remove();
	let cardGone = false;
	for (const [n, t] of p.turns) {
		if (t.box.isConnected) continue;
		if (t.agents) cardGone = true;
		p.turns.delete(n);
	}
	for (const [id, d] of p.tools) if (!d.row.isConnected) p.tools.delete(id);
	pruneCustomCalls(p.custom, (turn) => p.turns.has(turn), replaying);
	for (const [id, sub] of p.subagents) if (!sub.root.isConnected) p.subagents.delete(id);
	for (const [id, sub] of p.messaged) if (!sub.root.isConnected) p.messaged.delete(id);
	// The sidebar shows the latest turn's subagents; that turn is gone, so is its list.
	if (cardGone) setRoleAgents(p.role, null);
	setContext(p.role, undefined);
	touched();
}

/** A finished background task's card goes into the chat, at the end of its turn's box. */
const placeTask = (role: Role, turn: number) => (card: HTMLElement) => {
	const t = turnBox(role, turn);
	t.box.append(enter(card));
	t.kind = "task";
	touched();
};

export function clearPane(p: Pane) {
	// Keeps a pane banner attached (setPaneBanner), so an input focused in it is not blurred by a replay.
	clearLog(p.role, p.log);
	clearPending(p.role);
	answered.delete(p.role);
	p.turns.clear();
	p.tools.clear();
	clearCustomCalls(p.custom, replaying);
	p.subagents.clear();
	p.messaged.clear();
	setRoleAgents(p.role, null);
	delete p.log.dataset.view;
	p.stick = true;
	if (p.viewing) viewSubagent(p.role, undefined);
	setContext(p.role, undefined);
	clearTasks(p);
}

/** The status line of the progress indicator above the composer. */
function progress(role: Role, a: AgentEvent) {
	let label: string | undefined;
	if (a.type === "thinking" && !a.parentId) label = "Thinking";
	else if ((a.type === "text" || a.type === "narration") && !a.parentId) label = "Writing";
	else if (a.type === "tool") {
		const running = [...panes[role].subagents.values()].filter((x) => x.status === "running").length;
		if (a.status === "started" && a.name === ASK_TOOL) label = "Asking you a question";
		// Its summary lists the sessions still pending (updated as they finish).
		else if (a.status === "started" && a.name === WAIT_TOOL_NAME) label = a.summary ? `Waiting on ${a.summary}` : "Waiting for other sessions";
		else if (a.status === "started") label = isSubagentCall(a) && !a.parentId ? `Running ${a.name.replace(/^(Agent|Task)\((.*)\)$/, "$2")} subagent` : `Running ${a.name}${a.summary ? ` \u00b7 ${a.summary}` : ""}`;
		else if (running) label = `Waiting on ${running} subagent${running === 1 ? "" : "s"}`;
		else label = "Working";
	} else if (a.type === "task" && a.status === "running") label = `Waiting on background task \u00b7 ${a.description}`;
	// Replaying history (switching sessions) swaps the label at once instead of sliding it.
	if (label) setBusyLabel(panes[role].busy, label, replaying);
}

/** Render one transcript event; other events are ignored. */
export function renderEvent(e: SessionEvent): void {
	if (!replaying) notifyEvent(e);
	// A role without a pane (an app's events for agents the page does not show) has nowhere to render.
	if ("role" in e && typeof e.role === "string" && !panes[e.role]) return;
	switch (e.type) {
		case "user":
			// Sent for the agent only: no bubble (and no answers to note).
			if ((e.source === "chat" || e.source === "steer") && e.hidden) break;
			// The echo of a message sent with attachments replaces its pending bubble.
			if ((e.source === "chat" || e.source === "steer") && !replaying) dropPending(e.role);
			if (e.source === "steer") {
				const node = enter(userMessage(e));
				const sub = e.to && panes[e.role].subagents.get(e.to.id);
				if (sub) placeIn(sub, node);
				// Queued, it waits at the foot of the log (later output goes above it) until it is delivered.
				else if (e.queued) {
					panes[e.role].log.append(node);
					touched();
				}
				else placeSteer(e.role, e.turn, node);
			}
			else if (e.source === "question") {
				// The answers go right after their question card (or at the end when the card is gone).
				const card = document.getElementById(`question-${e.id}`);
				const msg = userMessage(e);
				if (card) {
					card.after(enter(msg));
					touched();
				} else append(e.role, msg);
			} else append(e.role, userMessage(e));
			if (e.role !== primaryRole() && e.text.startsWith(ANSWERS_HEAD)) answered.add(e.role);
			break;
		case "steer-delivered":
			steerDelivered(e.role, e.ids, e.turn);
			break;
		case "steer-undelivered":
			steerCancelled(e.role, e.id, "Not delivered: the turn ended first");
			break;
		case "steer-cancelled":
			steerCancelled(e.role, e.id);
			break;
		case "turn-start": {
			turnBox(e.role, e.turn);
			break;
		}
		case "agent": {
			const a = e.event;
			progress(e.role, a);
			// Anything else arriving where a thinking block streams means that thinking has finished.
			if (a.type !== "thinking" && a.type !== "context") endThinking("parentId" in a && a.parentId ? panes[e.role].subagents.get(a.parentId) : panes[e.role].turns.get(e.turn));
			// New work under a finished subagent means it was resumed (its final hand-back excepted).
			if ((a.type === "text" || a.type === "thinking" || a.type === "narration" || (a.type === "tool" && a.status === "started" && a.name !== HANDBACK)) && a.parentId) resumeSubagent(e.role, e.turn, panes[e.role].subagents.get(a.parentId));
			if (a.type === "text" || a.type === "thinking" || a.type === "narration") {
				if (!a.text) break;
				// Subagent output we cannot place (no known subagent) is dropped, as before.
				const target = a.parentId ? panes[e.role].subagents.get(a.parentId) : turnBox(e.role, e.turn);
				if (target) streamInto(target, a.type, a.text);
			} else if (a.type === "tool") toolRow(e.role, e.turn, a, e.ts);
			else if (a.type === "agent-message") agentMessage(e.role, e.turn, a);
			else if (a.type === "tool-summary") toolSummary(e.role, e.turn, a.summary, a.toolIds);
			else if (a.type === "image") agentImage(e.role, e.turn, a);
			else if (a.type === "suggestion") {
				// A card the user dismissed stays gone when the transcript is replayed; one they started stays marked.
				const sid = shownSession ?? sessionId;
				const ref = { role: e.role, turn: e.turn, prompt: a.prompt };
				const status = suggestionStatus(sid, ref);
				if (status === "dismissed") break;
				const t = turnBox(e.role, e.turn);
				t.box.append(enter(suggestionCard(a, { onDismiss: () => markSuggestion(sid, ref, "dismissed"), onAccept: () => markSuggestion(sid, ref, "accepted"), accepted: status === "accepted" })));
				t.kind = "suggestion";
				touched();
			}
			else if (a.type === "context") {
				if (a.parentId) subagentContext(e.role, a.parentId, a);
				else setContext(e.role, a);
			}
			// A subagent's task (backgrounded, or messaged again) is not in the task strip: the subagent is listed in the
			// sidebar (made if need be, and moved to the latest turn's list), where its window has the stop controls; its
			// end settles the block. Other tasks go to the strip, as does one not yet placed (see taskSubagent), until it is.
			else if (a.type === "task") {
				// A messaged subagent's task reports under the SendMessage call, with its agent id as the task id; the
				// recipient that call was matched to (possibly by name) is the fallback when no subagent has that id.
				const p = panes[e.role];
				const id = a.toolId ?? "";
				const sub = p.subagents.get(id) ?? [...p.subagents.values()].find((s) => s.agentId === a.id) ?? p.messaged.get(id) ?? taskSubagent(e.role, e.turn, a);
				if (sub) {
					if (a.kind === "local_agent") sub.agentId ??= a.id;
					removeTask(p, a.id);
					if (!inSidebar(sub)) adoptSubagent(e.role, e.turn, sub);
					subagentTask(e.role, sub, a);
				} else taskEvent(p, a, placeTask(e.role, e.turn));
			}
			else if (a.type === "notice") {
				const t = turnBox(e.role, e.turn);
				t.box.append(enter(el("div", css.notice, a.text)));
				t.kind = "notice";
				touched();
			}
			break;
		}
		case "turn-end": {
			for (const d of panes[e.role].log.querySelectorAll<HTMLElement>("[data-live]")) delete d.dataset.live;
			endTasks(panes[e.role], placeTask(e.role, e.turn), replaying);
			stopRunning(e.role);
			const ok = turnOk(e.stopReason);
			const bits: string[] = [];
			if (e.stopReason === "cancelled") bits.push("Interrupted");
			else if (!ok) bits.push(`Stopped: ${e.stopReason}`);
			if (e.costUsd != null) bits.push(money(e.costUsd));
			const when = timeLabel(e.ts);
			if (bits.length || when) {
				const line = el("div", css.turnEnd, bits.join(" · "));
				if (when) {
					if (bits.length) line.append(" · ");
					line.append(when);
				}
				turnBox(e.role, e.turn).box.append(line);
			}
			// The reviewer has addressed the user's answers: offer to pass its reply on to the builder.
			const t = answered.delete(e.role) && ok ? panes[e.role].turns.get(e.turn) : undefined;
			if (t?.kind === "text" && t.block) {
				const reply = streamedText(t.block).trim();
				if (reply) t.box.append(forwardButton(e.role, reply));
			}
			const ended = panes[e.role].turns.get(e.turn);
			if (ended) openTurns.delete(ended);
			touched();
			break;
		}
		case "phase":
			appendAll(e.role, () => el("div", css.phase, cap(e.text)));
			break;
		case "loop-end": {
			const cost = e.costUsd != null ? ` · ${money(e.costUsd)}` : "";
			const why = STOPPED[e.stopped] ?? e.stopped;
			const passes = e.passes ? `${e.passes} pass${e.passes === 1 ? "" : "es"}, ` : "";
			appendAll(undefined, () => el("div", `${css.phase} ${css.end}`, `Loop finished: ${why} (${passes}${e.rounds} round${e.rounds === 1 ? "" : "s"})${cost}`));
			break;
		}
		case "outstanding-questions":
			append(e.role, outstandingBlock(e.role, e.questions, e.id));
			break;
		case "outstanding-resolved": {
			const box = document.getElementById(`outstanding-${e.id}`);
			if (box) resolveOutstandingBlock(box, e.answered);
			break;
		}
		case "outstanding-withdrawn": {
			const box = document.getElementById(`outstanding-${e.id}`);
			if (box) withdrawOutstandingQuestion(box, e.question, { replaying });
			break;
		}
		case "permission": {
			// Pending, the card waits at the foot of the log, under the turn that asked.
			const card = append(e.role, permissionCard(e));
			const t = [...panes[e.role].turns.values()].at(-1);
			if (t && openTurns.has(t)) permTurns.set(card, t);
			break;
		}
		case "permission-resolved": {
			const card = document.getElementById(`perm-${e.id}`);
			if (card) {
				card.classList.add(css.resolved);
				const message = (card as MessageCard).message;
				if (message) {
					// Collapse to a read-only disclosure: header and title, expanding to the message.
					const group = el("details", css.qGroup);
					const { header, title, body } = messageParts(message, true);
					const summary = el("summary");
					summary.append(header, title);
					group.append(summary, body);
					card.replaceChildren(group, el("div", css.permActions));
				}
				card.querySelector(`.${css.permActions}`)!.replaceChildren(el("span", e.allow ? css.allowed : css.denied, message ? (e.allow ? "Sent" : "Not sent") : e.allow ? "Allowed" : "Denied"));
				// Answered, it moves into its turn, so the output the agent goes on with follows it rather than
				// streaming into the turn above and leaving the card stranded below. A turn that has ended (or was
				// cleared or rewound away) keeps the card where it is, after that turn and before any later one.
				const t = permTurns.get(card);
				permTurns.delete(card);
				if (t && openTurns.has(t) && t.box.isConnected) insertInTurn(t, card);
			}
			break;
		}
		case "question": {
			// The question is asked mid-turn: put it in that turn's box, so the turn's later output follows it rather
			// than sitting above it.
			const t = [...panes[e.role].turns.values()].at(-1);
			if (t) insertInTurn(t, enter(questionCard(e)));
			else append(e.role, questionCard(e));
			break;
		}
		case "question-resolved": {
			const card = document.getElementById(`question-${e.id}`);
			if (card) {
				// Collapse to a read-only list of the questions; the answers follow as a user message.
				const questions = (card as HTMLElement & { questions?: Question[] }).questions ?? [];
				card.classList.add(css.resolved);
				card.replaceChildren();
				questionsView(questions, card, e.answers);
				if (!e.answers) card.appendChild(el("div", css.permActions)).append(el("span", css.denied, "Dismissed"));
			}
			break;
		}
		case "cleared":
			clearPane(panes[e.role]);
			break;
		case "rewound":
			rewindPane(panes[e.role], e.mid);
			break;
		case "info":
			if (e.setting) settingNote(e.role, e.setting, e.text);
			else appendAll(e.role, () => el("div", css.info, e.text));
			break;
		case "error":
			appendAll(e.role, () => errorView(e.message));
			break;
	}
}

/** An error line; usage-limit errors get a calm card with the reset time and the raw text tucked away. */
function errorView(message: string): HTMLElement {
	const limit = parseLimitError(message);
	if (!limit) return el("div", css.error, message);
	const card = el("div", css.limit);
	card.setAttribute("role", "status");
	const head = card.appendChild(el("div", css.limitTitle));
	head.append(icon({ d: "M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11ZM8 5v3.2l2 1.3" }), el("span", null, limit.backend ? `${cap(limit.backend)} usage limit reached` : "Usage limit reached"));
	if (limit.reason) card.appendChild(el("div", css.limitReason, limit.reason));
	const reset = limit.resetAt
		? `Resets at ${new Date(limit.resetAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}${limit.resetAt > Date.now() ? ` (in ${resetIn(limit.resetAt - Date.now())})` : ""}`
		: limit.resetText && `Resets ${limit.resetText}`;
	const hint = card.appendChild(el("div", css.limitHint));
	if (reset) hint.appendChild(el("strong", null, reset));
	hint.append(`${reset ? " · " : ""}Wait for the reset, or switch to another model to keep going.`);
	const raw = card.appendChild(el("details", css.limitRaw));
	raw.append(el("summary", null, "Details"), el("pre", null, message));
	return card;
}
