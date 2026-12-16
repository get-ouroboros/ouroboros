// Readable rendering of a tool call's input and output for the expandable tool rows.

import { type AgentList, type AgentStatus, describeCron, formatSeconds, isReadTool, isTaskStopTool, parseAgentList, parseScheduleInput, parseTaskStop, type ScheduleCall } from "@get-ouroboros/ouroboros-protocol";
import { cap, copyButton, el } from "./dom.ts";
import { toJsonText, tokenizeJson } from "./jsonHighlight.ts";
import { statusDot } from "./toolIcons.ts";
import s from "./toolDetails.module.css";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** A block taller than CAP (plus slack) is folded to CAP behind a fade; opened it grows to at most OPEN_MAX. */
const CAP = 220;
const SLACK = 24;
const OPEN_MAX = 640;

type Fold = { wrap: HTMLElement; toggle: HTMLButtonElement; open: boolean };
const folds = new WeakMap<Element, Fold>();

/** Measures a <pre> once it has layout (blocks are built detached) and on resize, folding it when it is tall. */
const foldObserver =
	typeof ResizeObserver === "undefined"
		? undefined
		: new ResizeObserver((entries) => {
				for (const e of entries) {
					const f = folds.get(e.target);
					if (f) applyFold(e.target as HTMLElement, f);
				}
			});

function applyFold(pre: HTMLElement, f: Fold) {
	const natural = pre.scrollHeight;
	const capped = natural > CAP + SLACK;
	const next = capped ? `${f.open ? Math.min(natural, OPEN_MAX) : CAP}px` : "";
	if (pre.style.maxHeight !== next) pre.style.maxHeight = next;
	// Folded back: show its start again (it no longer scrolls).
	if (!f.open) pre.scrollTop = 0;
	const state = capped ? (f.open ? "open" : "closed") : "";
	if ((f.wrap.dataset.fold ?? "") !== state) {
		if (state) f.wrap.dataset.fold = state;
		else delete f.wrap.dataset.fold;
	}
	f.toggle.hidden = !capped;
	f.toggle.textContent = f.open ? "Show less" : "Show all";
	f.toggle.setAttribute("aria-expanded", String(f.open));
}

/** Wraps a <pre> so it folds behind a fade and a "Show all" button when it is long. */
function foldable(pre: HTMLElement, wrapCls: string): { wrap: HTMLElement; toggle: HTMLButtonElement } {
	const wrap = el("div", wrapCls);
	const toggle = el("button", s.more, "Show all");
	toggle.type = "button";
	toggle.hidden = true;
	toggle.setAttribute("aria-expanded", "false");
	wrap.append(pre);
	const f: Fold = { wrap, toggle, open: false };
	folds.set(pre, f);
	toggle.addEventListener("click", () => {
		f.open = !f.open;
		applyFold(pre, f);
	});
	foldObserver?.observe(pre);
	return { wrap, toggle };
}

/** The label row: the label (with any chips) on the left, a copy button on the right when there is text to copy. */
function head(label: string, copyText?: string): { row: HTMLElement; label: HTMLElement } {
	const row = el("div", s.head);
	const l = el("div", s.label, label);
	row.append(l);
	if (copyText !== undefined) row.append(copyButton(s.copy!, `Copy ${label.toLowerCase()}`, copyText));
	return { row, label: l };
}

function block(label: string, text: string, cls?: "del" | "add", json = false, opts: { copy?: string; chip?: HTMLElement } = {}): HTMLElement {
	const box = el("div", s.section);
	const pre = el("pre", s.pre);
	if (json) {
		for (const tok of tokenizeJson(text)) {
			if (tok.kind) pre.append(el("span", s[tok.kind], tok.text));
			else pre.append(document.createTextNode(tok.text));
		}
	} else pre.textContent = text;
	const { wrap, toggle } = foldable(pre, cls ? `${s.wrap} ${s[cls]}` : s.wrap!);
	const h = head(label, opts.copy ?? text);
	if (opts.chip) h.label.append(opts.chip);
	box.append(h.row, wrap, toggle);
	return box;
}

/** Input or output; JSON (an object, or a string holding JSON) is pretty-printed and highlighted. */
function textBlock(label: string, value: unknown): HTMLElement {
	const { text, json } = toJsonText(value);
	return block(label, text, undefined, json);
}

/** The failed-call panel: a red mark, the message and a copy button. */
function errorBlock(message: string): HTMLElement {
	const box = el("div", s.error);
	const mark = statusDot("fail", true);
	mark.classList.add(s.errorIcon!);
	const text = message.trim() ? message : "The tool call failed.";
	box.append(mark, el("div", s.errorText, text), copyButton(s.copy!, "Copy error", text));
	return box;
}

function takeNum(o: Obj, k: string): number | undefined {
	const v = o[k];
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	if (!Number.isFinite(n)) return undefined;
	delete o[k];
	return n;
}

const formatMs = (ms: number) => (ms >= 1000 ? `${+(ms / 1000).toFixed(1)} s` : `${ms} ms`);

/** A shell command, with agy's WaitMsBeforeAsync shown as a chip beside the label. */
function commandBlock(cmd: string, waitMs?: number): HTMLElement {
	let chip: HTMLElement | undefined;
	if (waitMs !== undefined) {
		chip = el("span", s.chip, waitMs > 0 ? `async after ${formatMs(waitMs)}` : "async immediately");
		chip.title = `WaitMsBeforeAsync: ${waitMs}. The command runs in the foreground this long, then continues in the background.`;
	}
	// The "$ " prompt is for show; Copy gives the bare command.
	return block("Command", `$ ${cmd}`, undefined, false, { copy: cmd, chip });
}

/** Bash command, Edit old/new strings and file paths are shown as such; everything else as pretty JSON. */
export function renderInput(input: unknown, name?: string): HTMLElement[] {
	// A Read row already shows its path, so only its output is worth expanding.
	if (input == null || isReadTool(name)) return [];
	if (!isObj(input)) return [textBlock("Input", input)];
	const out: HTMLElement[] = [];
	const rest: Obj = { ...input };
	const take = (k: string) => {
		const v = str(rest[k]);
		if (v !== undefined) delete rest[k];
		return v;
	};
	const description = take("description");
	if (description !== undefined) out.push(block("Description", description));
	const cmd = take("command") ?? take("CommandLine");
	if (cmd !== undefined) out.push(commandBlock(cmd, takeNum(rest, "WaitMsBeforeAsync")));
	const path = take("file_path") ?? take("path") ?? take("notebook_path");
	if (path !== undefined) out.push(block("File", path));
	const oldS = take("old_string");
	const newS = take("new_string");
	if (oldS !== undefined) out.push(block("Replace", oldS, "del"));
	if (newS !== undefined) out.push(block("With", newS, "add"));
	const content = take("content");
	if (content !== undefined) out.push(block("Content", content));
	const prompt = take("prompt");
	if (prompt !== undefined) out.push(block("Prompt", prompt));
	if (Object.keys(rest).length) out.push(textBlock(out.length ? "Other input" : "Input", rest));
	return out;
}

/** The colour of each agent state's dot. */
const STATUS_TONE: Record<AgentStatus, "active" | "idle" | "ok" | "error"> = {
	busy: "active",
	running: "active",
	starting: "active",
	idle: "idle",
	waiting: "idle",
	paused: "idle",
	completed: "ok",
	failed: "error",
	stopped: "error",
};

/** A ListAgents result: this session, then each section's agents one per line, with the tool's own notes below. */
function agentListBlocks(list: AgentList, input: unknown): HTMLElement[] {
	const out: HTMLElement[] = [];
	const cursor = isObj(input) ? str(input.cursor) : undefined;
	if (cursor) out.push(block("Cursor", cursor));
	if (list.self) {
		const box = el("div", s.section);
		const line = el("div", s.agentSelf);
		line.append(el("span", s.agentName, list.self.name));
		if (list.self.ref) line.append(el("span", s.agentMuted, `[${list.self.ref}]`));
		box.append(head("This session").row, line);
		out.push(box);
	}
	for (const sec of list.sections) {
		const box = el("div", s.section);
		const { row, label } = head(sec.title);
		label.append(el("span", s.chip, String(sec.count)));
		const rows = el("div", `${s.pre} ${s.agentRows}`);
		for (const r of sec.rows) {
			const line = el("div", s.agentRow);
			const dot = el("span", s.agentDot);
			dot.setAttribute("aria-hidden", "true");
			if (r.status) dot.dataset.tone = STATUS_TONE[r.status];
			line.append(dot, el("span", s.agentName, r.name));
			if (r.ref) line.append(el("span", s.agentMuted, `[${r.ref}]`));
			const rest = r.status ? [r.status, ...r.fields] : r.fields;
			if (rest.length) line.append(el("span", s.agentMuted, rest.join(" · ")));
			rows.append(line);
		}
		if (!sec.rows.length) rows.append(el("div", s.agentMuted, "none"));
		box.append(row, rows);
		out.push(box);
	}
	if (list.notes.length) out.push(el("div", s.agentNotes, list.notes.join("\n")));
	return out;
}

/** What a manage_task result says: a kill confirmation, or a status report whose fields vary by agy version. */
export type ManageTaskResult =
	| { kind: "cancelled"; taskId: string }
	| { kind: "not-running"; taskId: string; status: string }
	| { kind: "input-sent"; taskId: string }
	| { kind: "list"; tasks: { taskId: string; summary?: string; description?: string; startTime?: string }[] }
	| {
			kind: "status";
			taskId?: string;
			/** The status word as agy wrote it, upper-cased (RUNNING, COMPLETED, FAILED, CANCELED, ...). */
			status?: string;
			createdAt?: string;
			completedAt?: string;
			/** The log file's path (file:// stripped, percent-decoding applied). */
			logPath?: string;
			/** The log output with \r\n normalised and a leading "<truncated N lines>" marker removed. */
			log?: string;
			/** N of a leading "<truncated N lines>" marker. */
			truncated?: number;
			/** The trailing "Last progress: …" line's text, e.g. "0s ago". */
			lastProgress?: string;
	  };

function decodePath(u: string): string {
	const p = u.replace(/^file:\/\//, "");
	try {
		return decodeURIComponent(p);
	} catch {
		return p;
	}
}

/** Parses a manage_task output ("Task: …\nStatus: …\nLog: …\nLog output:\n…" or `Task "…" cancelled.`); undefined if it is neither. */
export function parseManageTask(output: string | undefined): ManageTaskResult | undefined {
	if (!output) return undefined;
	const text = output.replace(/\r\n?/g, "\n");
	const kill = /^\s*Task "([^"]+)" (?:cancelled|canceled)\.?\s*$/.exec(text);
	if (kill) return { kind: "cancelled", taskId: kill[1]! };
	const idle = /^\s*Task "([^"]+)" is not running \(status: ([^)]*)\); nothing to kill\.?\s*$/.exec(text);
	if (idle) return { kind: "not-running", taskId: idle[1]!, status: idle[2]!.trim().toUpperCase() };
	const sent = /^\s*Input sent to task "([^"]+)"\.?\s*$/.exec(text);
	if (sent) return { kind: "input-sent", taskId: sent[1]! };
	if (/^\s*No background tasks are currently running\.?\s*$/.test(text)) return { kind: "list", tasks: [] };
	const listed = /^\s*You have \d+ background task\(s\) currently running:\s*\n(\[[\s\S]*\])\s*$/.exec(text);
	if (listed) {
		try {
			const arr: unknown = JSON.parse(listed[1]!);
			if (!Array.isArray(arr)) return undefined;
			const tasks: Extract<ManageTaskResult, { kind: "list" }>["tasks"] = [];
			for (const t of arr) {
				if (!isObj(t) || typeof t.taskId !== "string") return undefined;
				tasks.push({ taskId: t.taskId, summary: str(t.toolSummary), description: str(t.description), startTime: str(t.startTime) });
			}
			return { kind: "list", tasks };
		} catch {
			return undefined;
		}
	}
	const res: Extract<ManageTaskResult, { kind: "status" }> = { kind: "status" };
	const lines = text.split("\n");
	let i = 0;
	for (; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("Log output:")) {
			const first = line.slice("Log output:".length).trim();
			let log = [first, ...lines.slice(i + 1)].filter((l, j) => j > 0 || l !== "").join("\n");
			const m = /^<truncated (\d+) lines?>\n?/.exec(log);
			if (m) {
				res.truncated = Number(m[1]);
				log = log.slice(m[0].length);
			}
			const lp = /(?:^|\n)\n*Last progress: ([^\n]*)\s*$/.exec(log);
			if (lp) {
				res.lastProgress = lp[1]!.trim();
				log = log.slice(0, lp.index);
			}
			if (log.trim()) res.log = log.replace(/\n+$/, "");
			i = lines.length;
			break;
		}
		const m = /^(Task|Status|Log|Created At|Completed At):\s*(.*)$/.exec(line);
		if (m) {
			const v = m[2]!.trim();
			if (m[1] === "Task") res.taskId = v;
			else if (m[1] === "Status") res.status = v.toUpperCase();
			else if (m[1] === "Log") res.logPath = decodePath(v);
			else if (m[1] === "Created At") res.createdAt = v;
			else res.completedAt = v;
		} else if (line.trim()) return undefined;
	}
	return res.taskId || res.status ? res : undefined;
}

const shortRef = (id: string) => id.slice(id.lastIndexOf("/") + 1);

function manageTaskTone(status: string): "active" | "ok" | "error" | "idle" {
	if (/^(RUNNING|ACTIVE|PENDING|STARTED|IN_PROGRESS)$/i.test(status)) return "active";
	if (/^(COMPLETED|SUCCEEDED|SUCCESS|DONE)$/i.test(status)) return "ok";
	if (/^(FAILED|ERROR)$/i.test(status)) return "error";
	return "idle"; // canceled, stopped, unknown
}

function toneChip(text: string, tone: string): HTMLElement {
	const c = el("span", s.chip, text);
	c.dataset.tone = tone;
	return c;
}

/** The "Status" heading with its chip, and the time it happened under it. */
function statusBlock(chip?: HTMLElement, when?: string): HTMLElement {
	const box = el("div", s.section);
	const { row, label } = head("Status");
	box.append(row);
	if (chip) label.append(chip);
	if (when) box.append(el("div", s.agentMuted, when));
	return box;
}

/** A manage_task call: the action and task, then the status chip, log path and log output of its result. */
function manageTaskBlocks(input: unknown, output: string | undefined, failed: boolean): HTMLElement[] {
	const res = failed ? undefined : parseManageTask(output);
	const inp = isObj(input) ? input : {};
	const action = str(inp.Action) ?? str(inp.action);
	const taskId = str(inp.TaskId) ?? str(inp.taskId) ?? (res && res.kind !== "list" ? res.taskId : undefined);
	const out: HTMLElement[] = [];
	const label: Record<string, string> = { kill: "Stop", status: "Check status", list: "List tasks", send_input: "Send input" };
	if (action) out.push(block("Action", label[action.toLowerCase()] ?? action));
	if (taskId) {
		const b = block("Task", shortRef(taskId));
		b.querySelector("pre")!.title = taskId;
		out.push(b);
	}
	const sent = str(inp.Input);
	if (sent !== undefined) out.push(block("Input", sent));
	if (failed) {
		out.push(errorBlock(output ?? ""));
	} else if (!res) {
		if (output) out.push(textBlock("Output", output));
	} else if (res.kind === "cancelled") {
		out.push(statusBlock(toneChip("Cancelled", "idle")));
	} else if (res.kind === "not-running") {
		out.push(statusBlock(toneChip(res.status.toLowerCase(), manageTaskTone(res.status)), "Nothing to stop: it had already ended"));
	} else if (res.kind === "input-sent") {
		out.push(statusBlock(toneChip("Sent", "ok")));
	} else if (res.kind === "list") {
		const box = el("div", s.section);
		const { row, label: tasksLabel } = head("Tasks");
		tasksLabel.append(el("span", s.chip, String(res.tasks.length)));
		const rows = el("div", `${s.pre} ${s.agentRows}`);
		for (const t of res.tasks) {
			const line = el("div", s.agentRow);
			const ref = el("span", s.agentMuted, shortRef(t.taskId));
			ref.title = t.taskId;
			line.append(el("span", s.agentName, t.summary || t.description || shortRef(t.taskId)), ref);
			if (t.startTime) line.append(el("span", s.agentMuted, t.startTime));
			rows.append(line);
		}
		if (!res.tasks.length) rows.append(el("div", s.agentMuted, "none running"));
		box.append(row, rows);
		out.push(box);
	} else {
		const chip = res.status ? toneChip(res.status.toLowerCase(), manageTaskTone(res.status)) : undefined;
		const when = res.completedAt ? `Completed ${res.completedAt}` : res.createdAt ? `Created ${res.createdAt}` : res.lastProgress ? `Last progress ${res.lastProgress}` : undefined;
		if (chip || when) out.push(statusBlock(chip, when));
		if (res.logPath) out.push(block("Log file", res.logPath));
		if (res.log || res.truncated) {
			const b = res.log ? block("Log output", res.log) : el("div", s.section);
			if (!res.log) b.append(head("Log output").row);
			if (res.truncated) b.firstElementChild!.after(el("div", s.agentNotes, `${res.truncated} earlier line${res.truncated === 1 ? "" : "s"} not shown`));
			out.push(b);
		}
	}
	if (!out.length) out.push(el("p", s.empty, "No details reported."));
	return out;
}

/** An agy schedule call: when it fires, what it is sent, any limits, and the outcome. */
function scheduleBlocks(call: ScheduleCall, output: string | undefined, failed: boolean, startedAt?: number): HTMLElement[] {
	const when = el("div", s.section);
	const { row: whenRow, label } = head("When");
	label.append(el("span", s.chip, call.kind === "timer" ? "timer" : "recurring"));
	const body = el("div", s.schedBody);
	if (call.kind === "timer") {
		let text = `After ${formatSeconds(call.seconds)}`;
		if (startedAt !== undefined && !failed) text += ` · fires at ${new Date(startedAt + call.seconds * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
		body.append(el("span", null, text));
	} else {
		const d = describeCron(call.cron);
		if (d) body.append(el("span", null, cap(d)), el("span", `${s.agentMuted} ${s.schedMono}`, call.cron));
		else body.append(el("span", s.schedMono, call.cron));
	}
	when.append(whenRow, body);
	const out: HTMLElement[] = [when];
	const notes: { text: string; title?: string }[] = [];
	if (call.kind === "timer" && call.until === "any") notes.push({ text: "Cancelled early if any message arrives first" });
	else if (call.kind === "timer" && call.until) notes.push({ text: `Cancelled early when ${shortRef(call.until)} sends a message`, title: call.until });
	if (call.kind === "cron") {
		if (call.maxRuns) notes.push({ text: call.maxRuns === 1 ? "Runs at most once" : `Runs at most ${call.maxRuns} times` });
		if (call.exact) notes.push({ text: "Fires at the exact time (no jitter)" });
		if (call.daemon) notes.push({ text: "Independent of the current task" });
	}
	if (notes.length) {
		const box = el("div", s.schedNotes);
		for (const n of notes) {
			const line = el("div", s.agentNotes, n.text);
			if (n.title) line.title = n.title;
			box.append(line);
		}
		out.push(box);
	}
	if (call.prompt) out.push(block("Prompt sent when it fires", call.prompt));
	if (failed) out.push(errorBlock(output ?? ""));
	else if (output?.trim()) out.push(textBlock("Output", output));
	if (Object.keys(call.rest).length) out.push(textBlock("Other input", call.rest));
	return out;
}

const TASK_KINDS: Record<string, string> = { local_bash: "shell", local_agent: "subagent", monitor: "monitor", monitor_mcp: "monitor", local_workflow: "workflow", workflow: "workflow" };

/** A TaskStop call: the task it names, then how stopping it went. */
function taskStopBlocks(input: unknown, output: string | undefined, failed: boolean): HTMLElement[] {
	const inp = isObj(input) ? input : {};
	const res = parseTaskStop(output);
	const taskId = str(inp.task_id) || str(inp.shell_id) || res?.taskId;
	const out: HTMLElement[] = [];
	const stopped = !failed && res?.kind === "stopped" ? res : undefined;
	const chip = stopped?.taskType ? el("span", s.chip, TASK_KINDS[stopped.taskType] ?? stopped.taskType) : undefined;
	if (stopped?.command) {
		const shell = stopped.taskType === "local_bash";
		const b = block("Task", shell ? `$ ${stopped.command}` : stopped.command, undefined, false, { copy: stopped.command, chip });
		if (taskId) b.append(Object.assign(el("div", s.agentMuted, taskId), { title: "Task id" }));
		out.push(b);
	} else if (taskId) {
		const b = block("Task", taskId, undefined, false, { chip });
		b.querySelector("pre")!.title = "Task id";
		out.push(b);
	}
	if (!output?.trim() && !failed) return out.length ? out : [el("p", s.empty, "No details reported.")];
	if (stopped) out.push(statusBlock(toneChip("Stopped", "idle")));
	else if (res?.kind === "not-running") {
		out.push(statusBlock(toneChip(res.status, manageTaskTone(res.status)), "Nothing to stop: it had already ended"));
	} else if (res?.kind === "not-found") out.push(errorBlock(res.taskId ? `No task found with ID: ${res.taskId}` : "No such task found."));
	else if (failed) out.push(errorBlock(output ?? ""));
	else if (output) out.push(textBlock("Output", output));
	return out;
}

export function renderDetails(input: unknown, output: string | undefined, failed: boolean, name?: string, startedAt?: number): HTMLElement[] {
	const sched = name === "schedule" ? parseScheduleInput(input) : undefined;
	if (sched) return scheduleBlocks(sched, output, failed, startedAt);
	if (isTaskStopTool(name)) return taskStopBlocks(input, output, failed);
	if (name === "manage_task" || name === "Manage") return manageTaskBlocks(input, output, failed);
	const list = name === "ListAgents" && !failed && output ? parseAgentList(output) : undefined;
	if (list) return agentListBlocks(list, input);
	const parts = renderInput(input, name);
	if (failed) parts.push(errorBlock(output ?? ""));
	else if (output) parts.push(textBlock("Output", output));
	if (!parts.length) parts.push(el("p", s.empty, "No details reported."));
	return parts;
}
