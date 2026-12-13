import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgySessionFiles, type Manage } from "./agyFiles.ts";
import type { AgentEvent, BackgroundTask, TaskStatus } from "@get-ouroboros/ouroboros-protocol/types";

/** Background shell commands of agy (Antigravity): it backgrounds a command that outlives its wait, completes the
 *  tool call with just the command, and later writes a message file for the result. */

const OUTPUT_TAIL = 8000;
const POLL_MS = 1000;
const BACKGROUND_NOTE = "Continues in the background as a task.";
const RESULT_POLL_MS = 200;
const RESULT_WAIT_MS = 5000;

/** Whether an Execute's completed output is agy's "went to the background" result: only the command in a code fence. */
export function isBackgrounded(output: string | undefined): boolean {
	if (!output) return false;
	const t = output.trim();
	if (!/^```[^\n]*\n[\s\S]*\n?```$/.test(t)) return false;
	return !/Command exited with code|Command was terminated/.test(t);
}

export interface TaskMessage {
	toolCallId: string;
	ref: string;
	status: TaskStatus;
	summary?: string;
	output?: string;
}

const tail = (s: string) => (s.length > OUTPUT_TAIL ? `…${s.slice(-OUTPUT_TAIL)}` : s);

/** A messages/*.json file about a finished background task; undefined for any other message. */
export function parseTaskMessage(json: unknown): TaskMessage | undefined {
	if (!json || typeof json !== "object") return undefined;
	const m = json as Record<string, any>;
	const content = typeof m.content === "string" ? m.content : "";
	const head = /^Task id "([^"]+)" (finished|was canceled|was cancelled|failed|was killed|errored)[^\n]*(?:\n|$)/.exec(content);
	const toolCallId = m.sourceMetadata?.tool?.toolCall?.id;
	if (!head || typeof toolCallId !== "string") return undefined;
	const verb = head[2]!;
	const body = content.slice(head[0].length).trim();
	const codes = [...body.matchAll(/Command exited with code (-?\d+)/g)];
	const code = codes.length ? Number(codes[codes.length - 1]![1]) : undefined;
	const status: TaskStatus = /cancel|killed/.test(verb) ? "stopped" : verb === "finished" ? (code !== undefined && code !== 0 ? "failed" : "completed") : "failed";
	const title = m.renderDetails?.messageTitle;
	return { toolCallId, ref: head[1]!, status, summary: typeof title === "string" && title ? title : undefined, output: body ? tail(body) : undefined };
}

/** What the tracker remembers of a tool call's input, since agy's later updates of a call may omit it. */
interface CallInput {
	command?: string;
	manage?: Manage;
	/** When the call first arrived: a step file older than that holds an earlier call's result. */
	seenAt: number;
}

/** Overrides for a tool row the tracker recognises. */
export interface RowPatch {
	name?: string;
	summary?: string;
	output?: string;
}

/** A manage_task call's input, if it is one: `{Action: "list"}`, or an action on a `TaskId`. */
function manageInput(input: unknown): Manage | undefined {
	if (!input || typeof input !== "object") return undefined;
	const i = input as Record<string, unknown>;
	if (typeof i.Action !== "string") return undefined;
	const action = i.Action.toLowerCase();
	if (action === "list") return { action };
	if (typeof i.TaskId !== "string") return undefined;
	if (action === "status" || action === "kill" || action === "send_input") return { action, taskId: i.TaskId };
	return { action: "other", name: i.Action, taskId: i.TaskId };
}

const shortRef = (ref: string) => ref.slice(ref.lastIndexOf("/") + 1);

interface Tracked {
	task: BackgroundTask;
	dir: string;
}

export class AgyTaskTracker {
	private emit: (e: AgentEvent) => void = () => {};
	private tasks = new Map<string, Tracked>();
	private seen = new Set<string>();
	private calls = new Map<string, CallInput>();
	private timer?: ReturnType<typeof setInterval>;
	private files: AgySessionFiles;
	private lookups = new Set<ReturnType<typeof setInterval>>();

	/** @param sessionId the agy session whose brain dir holds the messages. */
	constructor(
		private sessionId: () => string | undefined,
		home: () => string = () => process.env.HOME || homedir(),
		/** How long and how often to look for a result that is not there yet. */
		private wait = { waitMs: RESULT_WAIT_MS, pollMs: RESULT_POLL_MS },
	) {
		this.files = new AgySessionFiles(home);
	}

	/** Events go to the most recent turn's callback, even after that turn ended. */
	setEmit(emit: (e: AgentEvent) => void): void {
		this.emit = emit;
	}

	/** Tracks a backgrounded command as a running detached task. */
	start(toolCallId: string, description: string, command: string | undefined): void {
		const sid = this.sessionId();
		if (!sid || this.tasks.has(toolCallId)) return;
		const dir = join(this.files.systemDir(sid), "messages");
		const task: BackgroundTask = { id: toolCallId, toolId: toolCallId, kind: "local_bash", description, command, status: "running", startedAt: Date.now(), detached: true };
		this.tasks.set(toolCallId, { task, dir });
		this.emit({ type: "task", ...task });
		this.timer ??= setInterval(() => this.poll(), POLL_MS);
		this.timer.unref?.();
	}

	/** A task's name for a full ref agy named: from a tracked task its message mapped, else (agy 1.5.30 never
	 *  completes a backgrounded command's call, so nothing maps it) from the session transcript. */
	private describe(ref: string): string | undefined {
		for (const { task } of this.tasks.values()) if (task.ref === ref) return task.description;
		return this.files.taskName(ref);
	}

	/** The result file of a manage_task call, if agy has written it. */
	private findResult(m: Manage, since: number): string | undefined {
		const sid = (m.action === "list" ? undefined : /^([\w-]+)\//.exec(m.taskId)?.[1]) ?? this.sessionId();
		return sid ? this.files.takeResult(m, sid, since) : undefined;
	}

	/** Polls for a manage_task call's result (agy writes it a moment after completing the call) and re-sends the row with it. */
	private watchResult(id: string, m: Manage, since: number): void {
		const started = Date.now();
		const t = setInterval(() => {
			const out = this.findResult(m, since);
			if (out === undefined && Date.now() - started < this.wait.waitMs) return;
			clearInterval(t);
			this.lookups.delete(t);
			if (out !== undefined) this.emit({ type: "tool", id, ...this.manageRow(m), status: "completed", output: out });
		}, this.wait.pollMs);
		t.unref?.();
		this.lookups.add(t);
	}

	/** A manage_task row: "Check on <task>" / "Stop <task>" (the short ref when the task isn't named yet), or "List background tasks". */
	private manageRow(m: Manage): { name: "manage_task"; summary: string } {
		if (m.action === "list") return { name: "manage_task", summary: "List background tasks" };
		const name = this.describe(m.taskId);
		const task = name ?? shortRef(m.taskId);
		let summary: string;
		if (m.action === "other") summary = `${m.name} ${task}`;
		else if (m.action === "send_input") summary = `Send input to ${task}`;
		else if (m.action === "kill") summary = `Stop ${task}`;
		else summary = name ? `Check on ${task}` : `Check ${task}`;
		return { name: "manage_task", summary };
	}

	/** A permission request's name and summary for a manage_task call ("Stop <task>"), so the prompt and its
	 *  notification say why agy asks; undefined for any other tool. The request may leave out the input the call's
	 *  tool_call already sent. */
	permissionRow(id: string, rawInput: unknown): RowPatch | undefined {
		const m = manageInput(rawInput) ?? this.calls.get(id)?.manage;
		return m && this.manageRow(m);
	}

	/** A tool_call or tool_call_update of agy: remembers the input's command or manage_task arguments (later updates
	 *  may omit the input). Returns the row's name and summary for a manage_task call, which win over agy's titles. */
	onToolUpdate(id: string, rawInput: unknown): RowPatch | undefined {
		let c = this.calls.get(id);
		const raw = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : undefined;
		if (raw) {
			c ??= { seenAt: Date.now() };
			if (typeof raw.CommandLine === "string") c.command = raw.CommandLine;
			c.manage = manageInput(raw) ?? c.manage;
			this.calls.set(id, c);
		}
		return c?.manage && this.manageRow(c.manage);
	}

	/** An agy tool call ended: a shell command that went to the background starts a task (its row says so instead of
	 *  echoing the command); a manage_task call keeps its name and summary. */
	onToolDone(id: string, kind: string | null | undefined, status: string, summary: string, output: string | undefined): RowPatch | undefined {
		const c = this.calls.get(id);
		this.calls.delete(id);
		if (c?.manage) {
			const patch: RowPatch = this.manageRow(c.manage);
			if (status === "completed" && !output && c.manage.action !== "other") {
				// agy leaves the result out of the call: it is in a step file, maybe not written yet.
				patch.output = this.findResult(c.manage, c.seenAt);
				if (patch.output === undefined) this.watchResult(id, c.manage, c.seenAt);
			}
			return patch;
		}
		if (kind !== "execute" || status !== "completed" || !isBackgrounded(output)) return undefined;
		this.start(id, summary, c?.command);
		return { output: BACKGROUND_NOTE };
	}

	/** Ends a running task with a final event; stops polling when none is left. */
	private finish(id: string, patch: Partial<BackgroundTask>): void {
		const t = this.tasks.get(id);
		if (!t || t.task.status !== "running") return;
		t.task = { ...t.task, ...patch, endedAt: Date.now() };
		this.emit({ type: "task", ...t.task });
		if (![...this.tasks.values()].some((x) => x.task.status === "running") && this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	poll(): void {
		const dirs = new Set([...this.tasks.values()].filter((t) => t.task.status === "running").map((t) => t.dir));
		for (const dir of dirs) {
			let names: string[];
			try {
				names = readdirSync(dir);
			} catch {
				continue;
			}
			for (const name of names) {
				if (!name.endsWith(".json")) continue;
				const key = join(dir, name);
				if (this.seen.has(key)) continue;
				let json: unknown;
				try {
					json = JSON.parse(readFileSync(key, "utf8"));
				} catch {
					continue; // maybe still being written: try again next poll
				}
				this.seen.add(key);
				this.onMessage(json);
			}
		}
	}

	private onMessage(json: unknown): void {
		const msg = parseTaskMessage(json);
		if (msg) {
			const t = this.tasks.get(msg.toolCallId);
			if (!t) return;
			t.task.ref = msg.ref;
			this.finish(msg.toolCallId, { status: msg.status, summary: msg.summary, output: msg.output, ref: msg.ref });
			return;
		}
		const content = (json as { content?: unknown } | null)?.content;
		if (typeof content === "string" && /server restart/i.test(content) && /background tasks/i.test(content)) {
			// A resumed conversation keeps the notices of earlier restarts: only one sent after a task started ends it.
			const at = Date.parse(String((json as { timestamp?: unknown }).timestamp ?? ""));
			for (const [id, t] of this.tasks) if (!Number.isFinite(at) || at >= (t.task.startedAt ?? 0)) this.finish(id, { status: "stopped", summary: "Stopped by an agy restart" });
		}
	}

	/** Ends every running task (agy session reset or closed) and stops polling. */
	stopAll(summary = "Ended with the agy session"): void {
		for (const id of this.tasks.keys()) this.finish(id, { status: "stopped", summary });
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.tasks.clear();
		this.calls.clear();
		for (const t of this.lookups) clearInterval(t);
		this.lookups.clear();
	}
}
