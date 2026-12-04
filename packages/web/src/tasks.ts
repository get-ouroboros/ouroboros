// Background tasks (backgrounded shell commands and subagents, Monitors, ...): a strip above each pane's composer
// with each task's status, description and elapsed time, a stop button while it runs and its output once it ends.

import type { BackgroundTask, Role } from "@zolbooo/ouroboros-protocol";
import { send } from "./connection.ts";
import { el } from "./dom.ts";
import type { Pane } from "./panes.ts";
import css from "./tasks.module.css";

interface Strip {
	root: HTMLElement;
	list: HTMLElement;
	count: HTMLElement;
	clear: HTMLButtonElement;
	tasks: Map<string, BackgroundTask>;
	rows: Map<string, HTMLDetailsElement>;
}

const strips = new Map<Role, Strip>();
let ticker: ReturnType<typeof setInterval> | undefined;

const KIND: Record<string, string> = { local_bash: "Shell", local_agent: "Agent", monitor: "Monitor", local_workflow: "Workflow", mcp_task: "MCP" };
const kindLabel = (k?: string) => (k ? (KIND[k] ?? k.replace(/^local_/, "").replace(/_/g, " ")) : "Task");

function strip(p: Pane): Strip {
	let s = strips.get(p.role);
	if (s && s.root.isConnected) return s;
	const root = el("div", css.strip);
	root.setAttribute("role", "region");
	root.setAttribute("aria-label", "Background tasks");
	root.hidden = true;
	const head = root.appendChild(el("div", css.head));
	const count = head.appendChild(el("span"));
	const clear = head.appendChild(el("button", css.clear, "Clear finished"));
	clear.type = "button";
	const list = root.appendChild(el("div"));
	p.busy.before(root);
	s = { root, list, count, clear, tasks: new Map(), rows: new Map() };
	const st = s;
	clear.addEventListener("click", () => removeTasks(st));
	strips.set(p.role, s);
	return s;
}

/** Removes the strip's finished tasks (all: every task) and re-renders it. */
function removeTasks(s: Strip, all = false) {
	for (const [id, t] of s.tasks)
		if (all || t.status !== "running") {
			s.tasks.delete(id);
			s.rows.get(id)?.remove();
			s.rows.delete(id);
		}
	render(s);
}

/** A task event of the role's pane. */
export function taskEvent(p: Pane, task: BackgroundTask) {
	const s = strip(p);
	s.tasks.set(task.id, task); // each event carries the task's full state
	renderRow(p.role, s, task.id);
	render(s);
}

/** The role's turn ended: whatever it still showed as running was stopped with it. */
export function endTasks(p: Pane) {
	const s = strips.get(p.role);
	if (!s) return;
	for (const [id, t] of s.tasks)
		if (t.status === "running") {
			s.tasks.set(id, { ...t, status: "stopped", endedAt: t.endedAt ?? Date.now() });
			renderRow(p.role, s, id);
		}
	render(s);
}

/** A new turn starts: finished tasks from earlier turns go. */
export function pruneTasks(p: Pane) {
	const s = strips.get(p.role);
	if (s) removeTasks(s);
}

export function clearTasks(p: Pane) {
	const s = strips.get(p.role);
	if (s) removeTasks(s, true);
}

function render(s: Strip) {
	const all = [...s.tasks.values()];
	const running = all.filter((t) => t.status === "running").length;
	s.root.hidden = !all.length;
	s.count.textContent = running ? `${running} background task${running === 1 ? "" : "s"} running` : `Background tasks`;
	s.clear.hidden = running === all.length;
	syncTicker();
}

function renderRow(role: Role, s: Strip, id: string) {
	const t = s.tasks.get(id)!;
	let row = s.rows.get(id);
	if (!row) {
		row = el("details", css.task);
		const sum = row.appendChild(el("summary"));
		sum.append(el("span", css.dot), el("span", css.kind), el("span", css.desc), el("span", css.time));
		const stop = sum.appendChild(el("button", css.stop, "Stop"));
		stop.type = "button";
		stop.addEventListener("click", (ev) => {
			ev.preventDefault();
			stop.disabled = true;
			send({ type: "stopTask", role, taskId: id });
		});
		const msgBtn = sum.appendChild(el("button", css.stop, "Stop & message"));
		msgBtn.type = "button";
		const form = el("form", css.msgForm);
		form.hidden = true;
		const input = form.appendChild(el("input", css.msgInput));
		input.type = "text";
		input.placeholder = "Message for the main agent…";
		msgBtn.addEventListener("click", (ev) => {
			ev.preventDefault();
			row!.open = true;
			form.hidden = false;
			msgBtn.setAttribute("aria-expanded", "true");
			input.focus();
		});
		input.addEventListener("keydown", (ev) => {
			if (ev.key === "Escape") {
				ev.preventDefault();
				ev.stopPropagation();
				form.hidden = true;
				msgBtn.setAttribute("aria-expanded", "false");
				msgBtn.focus();
			}
		});
		form.addEventListener("submit", (ev) => {
			ev.preventDefault();
			const message = input.value.trim();
			if (!message) return;
			msgBtn.disabled = stop.disabled = input.disabled = true;
			form.hidden = true;
			send({ type: "stopTask", role, taskId: id, message });
		});
		row.append(form, el("div", css.body));
		s.rows.set(id, row);
		s.list.append(row);
	}
	row.dataset.status = t.status;
	const q = (c: string) => row!.querySelector<HTMLElement>(`.${c}`)!;
	q(css.dot).title = t.status;
	q(css.kind).textContent = t.subagentType ? `${kindLabel(t.kind)} · ${t.subagentType}` : kindLabel(t.kind);
	q(css.desc).textContent = t.description || t.id;
	q(css.desc).title = t.description;
	q(css.time).textContent = elapsed(t);
	const stop = q(css.stop) as HTMLButtonElement;
	stop.hidden = t.status !== "running";
	stop.setAttribute("aria-label", `Stop ${t.description || "task"}`);
	const msgBtn = stop.nextElementSibling as HTMLButtonElement;
	msgBtn.hidden = t.status !== "running" || t.kind !== "local_agent";
	msgBtn.setAttribute("aria-label", `Stop ${t.description || "subagent"} and message the main agent`);
	const form = q(css.msgForm);
	if (msgBtn.hidden) form.hidden = true;
	msgBtn.setAttribute("aria-expanded", String(!form.hidden));
	q(css.msgInput).setAttribute("aria-label", `Message to the main agent about stopping ${t.description || "the subagent"}`);
	const body = q(css.body);
	body.replaceChildren();
	if (t.command) body.append(el("pre", css.command, t.command));
	if (t.summary) body.append(el("p", css.summary, t.summary));
	if (t.output) body.append(el("pre", css.output, t.output));
	if (!t.summary && !t.output) body.append(el("span", css.empty, t.status === "running" ? "Running…" : `${statusText(t)}; no output.`));
}

const statusText = (t: BackgroundTask) => (t.status === "completed" ? "Completed" : t.status === "failed" ? "Failed" : "Stopped");

function elapsed(t: BackgroundTask): string {
	if (!t.startedAt) return t.status === "running" ? "" : statusText(t);
	const ms = (t.endedAt ?? Date.now()) - t.startedAt;
	const sec = Math.max(0, Math.round(ms / 1000));
	const text = sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
	return t.status === "running" ? text : `${statusText(t)} · ${text}`;
}

/** Ticks the elapsed time of running tasks once a second, only while there are any. */
function syncTicker() {
	const live = [...strips.values()].some((s) => [...s.tasks.values()].some((t) => t.status === "running"));
	if (live && !ticker)
		ticker = setInterval(() => {
			for (const s of strips.values())
				for (const [id, t] of s.tasks)
					if (t.status === "running") {
						const time = s.rows.get(id)?.querySelector<HTMLElement>(`.${css.time}`);
						if (time) time.textContent = elapsed(t);
					}
		}, 1000);
	else if (!live && ticker) {
		clearInterval(ticker);
		ticker = undefined;
	}
}
