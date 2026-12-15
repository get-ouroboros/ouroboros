// Background tasks (backgrounded shell commands, Monitors, workflows, ...): a strip above each pane's composer lists
// the running ones, each as a collapsed card made like a tool call's (kind icon, name, description, command, status
// mark and elapsed time, a quiet Stop button, chevron). A task that ends leaves the strip and goes into the chat as
// the same kind of card with its status and output (see finishTask).
// Subagents are not listed here: they are always in the sessions sidebar (see transcript.ts), and the stop controls
// of their windows' title bars are made here.

import { send } from "@get-ouroboros/ouroboros-client";
import { type BackgroundTask, countdownText, type Role, type Wakeup } from "@get-ouroboros/ouroboros-protocol";
import { copyButton, el } from "./dom.ts";
import css from "./tasks.module.css";
import { chevron, statusMark, toolIcon } from "./toolIcons.ts";

/** What tasks.ts needs of a pane (the real Pane has these). */
type TaskPane = { role: Role; busy: HTMLElement; log: HTMLElement };

interface Strip {
	root: HTMLElement;
	list: HTMLElement;
	count: HTMLElement;
	tasks: Map<string, BackgroundTask>;
	rows: Map<string, HTMLDetailsElement>;
}

const strips = new Map<Role, Strip>();
/** Each role's chat cards of finished tasks, by task id. */
const cards = new Map<Role, Map<string, HTMLDetailsElement>>();
let ticker: ReturnType<typeof setInterval> | undefined;

const KIND: Record<string, string> = { local_bash: "Shell", local_agent: "Agent", monitor: "Monitor", local_workflow: "Workflow", mcp_task: "MCP" };
const kindLabel = (k?: string) => (k ? (KIND[k] ?? k.replace(/^local_/, "").replace(/_/g, " ")) : "Task");

/** The tool name whose glyph stands for each task kind. */
const KIND_ICON: Record<string, string> = { local_bash: "Bash", local_agent: "Agent", monitor: "Monitor", local_workflow: "Workflow", mcp_task: "mcp__" };

function strip(p: TaskPane): Strip {
	let s = strips.get(p.role);
	if (s && s.root.isConnected) return s;
	const root = el("div", css.strip);
	root.setAttribute("role", "region");
	root.setAttribute("aria-label", "Background tasks");
	root.hidden = true;
	const head = root.appendChild(el("div", css.head));
	const count = head.appendChild(el("span"));
	const list = root.appendChild(el("div", css.list));
	p.busy.before(root);
	s = { root, list, count, tasks: new Map(), rows: new Map() };
	strips.set(p.role, s);
	return s;
}

/** A subagent's background task, as its window's stop controls see it (a new task is a new object). */
interface SubagentTask {
	id: string;
	running: boolean;
}

/** The Stop and "Stop & message" controls of a subagent window's title bar. */
export interface StopControls {
	root: HTMLElement;
	/** Show them for this subagent's task (hidden unless it runs); `what` names it in the labels. */
	show(task: SubagentTask | undefined, what: string): void;
}

/** Each task's stop-control state, so it survives showing another subagent in between: `stopping` once a stop was sent
 *  (the controls stay disabled), `draft` the "Stop & message" note while its form is open. */
const stopState = new WeakMap<SubagentTask, { stopping?: boolean; draft?: string }>();

/** Stop controls for a role's subagent windows: Stop sends stopTask, "Stop & message" a note for the main agent with it. */
export function stopControls(role: Role): StopControls {
	const root = el("span", css.stopControls);
	root.hidden = true;
	const stop = root.appendChild(el("button", css.stop, "Stop"));
	stop.type = "button";
	const msgBtn = root.appendChild(el("button", css.stop, "Stop & message"));
	msgBtn.type = "button";
	const form = root.appendChild(el("form", css.stopForm));
	const input = form.appendChild(el("input", css.stopInput));
	input.type = "text";
	input.placeholder = "Message for the main agent\u2026";
	let task: SubagentTask | undefined;
	let what = "";
	const state = () => {
		let st = stopState.get(task!);
		if (!st) stopState.set(task!, (st = {}));
		return st;
	};
	const sync = () => {
		const st = (task && stopState.get(task)) ?? {};
		root.hidden = !task?.running;
		stop.disabled = msgBtn.disabled = input.disabled = !!st.stopping;
		form.hidden = st.draft === undefined;
		if (input.value !== (st.draft ?? "")) input.value = st.draft ?? "";
		stop.setAttribute("aria-label", `Stop ${what}`);
		msgBtn.setAttribute("aria-label", `Stop ${what} and message the main agent`);
		msgBtn.setAttribute("aria-expanded", String(!form.hidden));
		input.setAttribute("aria-label", `Message to the main agent about stopping ${what}`);
	};
	stop.addEventListener("click", () => {
		if (!task) return;
		state().stopping = true;
		sync();
		send({ type: "stopTask", role, taskId: task.id });
	});
	msgBtn.addEventListener("click", () => {
		if (!task) return;
		state().draft ??= "";
		sync();
		input.focus();
	});
	input.addEventListener("input", () => {
		if (task) state().draft = input.value;
	});
	input.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape" || !task) return;
		ev.preventDefault();
		ev.stopPropagation();
		state().draft = undefined;
		sync();
		msgBtn.focus();
	});
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const message = input.value.trim();
		if (!task || !message) return;
		Object.assign(state(), { stopping: true, draft: undefined });
		sync();
		send({ type: "stopTask", role, taskId: task.id, message });
	});
	return {
		root,
		show(t, w) {
			task = t;
			what = w;
			sync();
		},
	};
}

/** The role's chat card for a task, if it is still in the log (rewinding or clearing removes it without telling us). */
function liveCard(p: TaskPane, id: string): HTMLDetailsElement | undefined {
	const card = cards.get(p.role)?.get(id);
	if (card && !p.log.contains(card)) {
		cards.get(p.role)!.delete(id);
		return undefined;
	}
	return card;
}

/** A task that has ended leaves the strip and is shown in the chat: its card is updated in place, or made and given to `place`. */
function finishTask(p: TaskPane, task: BackgroundTask, place: (card: HTMLElement) => void) {
	const s = strips.get(p.role);
	if (s) {
		dropRow(s, task.id);
		render(s);
	}
	const old = liveCard(p, task.id);
	if (old) return fillRow(old, task);
	const card = buildRow();
	card.classList.add(css.card!);
	fillRow(card, task);
	let m = cards.get(p.role);
	if (!m) cards.set(p.role, (m = new Map()));
	m.set(task.id, card);
	place(card);
}

/** A task event of the role's pane. A running task is shown in the strip; one that has ended goes into the chat
 *  (`place` puts a new card there). */
export function taskEvent(p: TaskPane, task: BackgroundTask, place: (card: HTMLElement) => void) {
	if (task.status !== "running") return finishTask(p, task, place);
	const s = strip(p);
	s.tasks.set(task.id, task); // each event carries the task's full state
	renderRow(p.role, s, task.id);
	render(s);
}

function dropRow(s: Strip, id: string) {
	s.tasks.delete(id);
	s.rows.get(id)?.remove();
	s.rows.delete(id);
}

function emptyStrip(s: Strip) {
	s.tasks.clear();
	s.rows.clear();
	s.list.replaceChildren();
	render(s);
}

/** A task now shown elsewhere (a subagent's, once placed in the sidebar) leaves the role's strip and chat. */
export function removeTask(p: TaskPane, id: string) {
	const s = strips.get(p.role);
	if (s?.tasks.has(id)) {
		dropRow(s, id);
		render(s);
	}
	liveCard(p, id)?.remove();
	cards.get(p.role)?.delete(id);
}

/** The role's turn ended: whatever the strip still showed as running was stopped with it, and goes into the chat.
 *  Live it ends now; a replayed one has no known end time. Detached tasks outlive the turn and stay in the strip
 *  until their own final event arrives. */
export function endTasks(p: TaskPane, place: (card: HTMLElement) => void, replaying: boolean) {
	const s = strips.get(p.role);
	if (!s) return;
	const ended = [...s.tasks.values()].filter((t) => !t.detached);
	for (const t of ended) finishTask(p, { ...t, status: "stopped", endedAt: t.endedAt ?? (replaying ? undefined : Date.now()) }, place);
}

/** Empties the role's strip and forgets its chat cards. */
export function clearTasks(p: TaskPane) {
	const s = strips.get(p.role);
	if (s) emptyStrip(s);
	cards.delete(p.role);
	wakeupState(p, undefined);
}

function render(s: Strip) {
	const running = s.tasks.size;
	s.root.hidden = !running;
	s.count.textContent = `${running} background task${running === 1 ? "" : "s"} running`;
	syncTicker();
}

/** An empty task row; `onStop` adds its stop button. */
function buildRow(onStop?: () => void): HTMLDetailsElement {
	const row = el("details", css.task);
	const sum = row.appendChild(el("summary"));
	const main = el("span", css.main);
	main.append(el("span", css.name), el("span", css.desc), el("span", css.cmd));
	const status = el("span", css.status);
	status.append(el("span", css.mark), el("span", css.stateText), el("span", css.time));
	sum.append(el("span", css.toolIcon), main, status);
	if (onStop) {
		const stop = sum.appendChild(el("button", css.stop, "Stop"));
		stop.type = "button";
		stop.addEventListener("click", (ev) => {
			ev.preventDefault();
			stop.disabled = true;
			onStop();
		});
	}
	const chev = sum.appendChild(el("span", css.chev));
	chev.append(chevron());
	row.append(el("div", css.body));
	return row;
}

/** A `pre` of `text` with a Copy button in its top-right corner (copies `text` raw). */
function copyable(cls: string, text: string, label: string): HTMLElement {
	const box = el("div", css.copyable);
	box.append(el("pre", cls, text), copyButton(css.copy!, label, text));
	return box;
}

/** Shows the task's state in a row made by buildRow. */
function fillRow(row: HTMLDetailsElement, t: BackgroundTask) {
	const changed = row.dataset.status !== t.status;
	row.dataset.status = t.status;
	const q = (c: string) => row.querySelector<HTMLElement>(`.${c}`)!;
	const ref = t.ref ? t.ref.slice(t.ref.lastIndexOf("/") + 1) : undefined;
	// The command's first line, unless the description already is the command (some backends describe a shell task by it).
	const first = t.command && t.description?.trim() !== t.command.trim() ? t.command.trim().split("\n", 1)[0]! : "";
	// The header (not the whole card, whose body has its own text) names the task; the command only when it adds to the description.
	(row.firstElementChild as HTMLElement).title = [t.description, first && t.command].filter(Boolean).join("\n");
	if (!q(css.toolIcon).firstChild) q(css.toolIcon).replaceChildren(toolIcon(KIND_ICON[t.kind ?? ""] ?? ""));
	q(css.name).textContent = [kindLabel(t.kind), t.subagentType, ref].filter(Boolean).join(" · ");
	q(css.name).title = t.ref ?? "";
	q(css.desc).textContent = t.description || t.id;
	q(css.desc).title = t.description;
	q(css.cmd).textContent = first;
	// Same status again (a progress update): keep the mark, so its spinner doesn't restart.
	if (changed) q(css.mark).replaceChildren(statusMark(t.status, true));
	const time = duration(t);
	q(css.stateText).textContent = t.status === "failed" ? "Failed" : t.status === "stopped" ? "Stopped" : t.status === "completed" && !time ? "Completed" : "";
	q(css.time).textContent = time;
	const stop = row.querySelector<HTMLButtonElement>(`.${css.stop}`);
	stop?.setAttribute("aria-label", `Stop ${t.description || "task"}`);
	const body = q(css.body);
	body.replaceChildren();
	if (t.command) body.append(copyable(css.command!, t.command, "Copy command"));
	const summary = shownSummary(t);
	if (summary) body.append(el("p", css.summary, summary));
	if (t.output) body.append(copyable(css.output!, t.output, "Copy output"));
	if (t.detached && t.status === "running") body.append(el("p", css.hint, "Runs in agy's background; it keeps going after the turn ends."));
	if (!summary && !t.output) body.append(el("span", css.empty, t.status === "running" ? "Running…" : `${statusText(t)}; no output.`));
}

/** The task's summary without the command it repeats: the SDK says `Background command "<command>" completed
 *  (exit code 0)`, and the command (often many lines) is already shown above it. */
function shownSummary(t: BackgroundTask): string | undefined {
	const s = t.summary?.trim();
	if (!s || !t.command) return s || undefined;
	const quoted = [`"${t.command}"`, `"${t.command.trim()}"`].find((q) => s.includes(q));
	if (!quoted) return s;
	return s.replace(quoted, "").replace(/ {2,}/g, " ").trim() || undefined;
}

function renderRow(role: Role, s: Strip, id: string) {
	const t = s.tasks.get(id)!;
	let row = s.rows.get(id);
	if (!row) {
		row = buildRow(t.detached ? undefined : () => send({ type: "stopTask", role, taskId: id }));
		s.rows.set(id, row);
		s.list.append(row);
	}
	fillRow(row, t);
}

const statusText = (t: BackgroundTask) => (t.status === "completed" ? "Completed" : t.status === "failed" ? "Failed" : "Stopped");

/** The task's running or total time ("2s", "10m 12s"), or "" while it is not known (a replayed end). */
function duration(t: BackgroundTask): string {
	if (!t.startedAt) return "";
	if (t.status !== "running" && !t.endedAt) return "";
	const ms = (t.endedAt ?? Date.now()) - t.startedAt;
	const sec = Math.max(0, Math.round(ms / 1000));
	return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** A role's pending-wakeup row (a ScheduleWakeup of the agent): a countdown, the reason and a cancel button. */
interface WakeupRow {
	root: HTMLElement;
	label: HTMLElement;
	reason: HTMLElement;
	cancel: HTMLButtonElement;
	at: number;
}

const wakeups = new Map<Role, WakeupRow>();

const wakeupLabel = (at: number) => {
	const left = at - Date.now();
	return left <= 0 ? "Wakes up now" : countdownText(left, "Wakes up in");
};

/** Shows, updates or removes the role's pending wakeup row, per its state (call on every state event). */
export function wakeupState(p: TaskPane, wakeup: Wakeup | undefined) {
	let w = wakeups.get(p.role);
	if (!wakeup) {
		w?.root.remove();
		wakeups.delete(p.role);
		return syncTicker();
	}
	if (!w || !w.root.isConnected) {
		const root = el("div", css.wakeup);
		root.setAttribute("role", "status");
		const label = root.appendChild(el("span", css.wakeupLabel));
		const reason = root.appendChild(el("span", css.desc));
		const cancel = root.appendChild(el("button", css.stop, "\u00d7"));
		cancel.type = "button";
		cancel.setAttribute("aria-label", "Cancel scheduled wakeup");
		cancel.title = "Cancel the scheduled wakeup";
		cancel.addEventListener("click", () => {
			cancel.disabled = true;
			send({ type: "cancelWakeup", role: p.role });
		});
		p.busy.before(root);
		w = { root, label, reason, cancel, at: wakeup.at };
		wakeups.set(p.role, w);
	}
	w.at = wakeup.at;
	w.cancel.disabled = false;
	w.label.textContent = wakeupLabel(wakeup.at);
	w.label.title = `Wakes up at ${new Date(wakeup.at).toLocaleString()}`;
	w.root.title = w.label.title;
	w.reason.textContent = wakeup.reason ?? "";
	w.reason.title = wakeup.reason ?? "";
	w.reason.hidden = !wakeup.reason;
	syncTicker();
}

/** Ticks the elapsed time of running tasks and the wakeup countdowns once a second, only while there are any. */
function syncTicker() {
	const live = wakeups.size > 0 || [...strips.values()].some((s) => s.tasks.size > 0);
	if (live && !ticker)
		ticker = setInterval(() => {
			for (const w of wakeups.values()) w.label.textContent = wakeupLabel(w.at);
			for (const s of strips.values())
				for (const [id, t] of s.tasks)
					if (t.status === "running") {
						const time = s.rows.get(id)?.querySelector<HTMLElement>(`.${css.time}`);
						if (time) time.textContent = duration(t);
					}
		}, 1000);
	else if (!live && ticker) {
		clearInterval(ticker);
		ticker = undefined;
	}
}
