import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, BackgroundTask, TaskStatus } from "@get-ouroboros/ouroboros-protocol/types";

/** Background shell commands of agy (Antigravity): it backgrounds a command that outlives its wait, completes the
 *  tool call with just the command, and later writes a message file for the result. */

const OUTPUT_TAIL = 8000;
const POLL_MS = 1000;
const BACKGROUND_NOTE = "Continues in the background as a task.";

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

interface Manage {
	action: string;
	taskId: string;
}

/** What the tracker remembers of a tool call's input, since agy's later updates of a call may omit it. */
interface CallInput {
	command?: string;
	manage?: Manage;
}

/** Overrides for a tool row the tracker recognises. */
export interface RowPatch {
	name?: string;
	summary?: string;
	output?: string;
}

/** `{Action, TaskId}` of a manage_task call's input, if it is one. */
function manageInput(input: unknown): Manage | undefined {
	if (!input || typeof input !== "object") return undefined;
	const i = input as Record<string, unknown>;
	if (typeof i.TaskId !== "string" || typeof i.Action !== "string") return undefined;
	return { action: i.Action.toLowerCase(), taskId: i.TaskId };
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

	/** @param sessionId the agy session whose brain dir holds the messages. */
	constructor(private sessionId: () => string | undefined, private home: () => string = () => process.env.HOME || homedir()) {}

	/** Events go to the most recent turn's callback, even after that turn ended. */
	setEmit(emit: (e: AgentEvent) => void): void {
		this.emit = emit;
	}

	/** Tracks a backgrounded command as a running detached task. */
	start(toolCallId: string, description: string, command: string | undefined): void {
		const sid = this.sessionId();
		if (!sid || this.tasks.has(toolCallId)) return;
		const dir = join(this.home(), ".gemini", "antigravity-cli", "brain", sid, ".system_generated", "messages");
		const task: BackgroundTask = { id: toolCallId, toolId: toolCallId, kind: "local_bash", description, command, status: "running", startedAt: Date.now(), detached: true };
		this.tasks.set(toolCallId, { task, dir });
		this.emit({ type: "task", ...task });
		this.timer ??= setInterval(() => this.poll(), POLL_MS);
		this.timer.unref?.();
	}

	/** The tracked task's description for a full ref agy named, once its message has mapped it. */
	private describe(ref: string): string | undefined {
		for (const { task } of this.tasks.values()) if (task.ref === ref) return task.description;
		return undefined;
	}

	/** A manage_task row's summary: "Check on <task>" / "Stop <task>", or the short ref when the task isn't mapped yet. */
	private manageSummary(m: Manage): string {
		const desc = this.describe(m.taskId);
		const stop = m.action === "kill";
		return desc ? `${stop ? "Stop" : "Check on"} ${desc}` : `${stop ? "Stop" : "Check"} ${shortRef(m.taskId)}`;
	}

	/** A permission request's name and summary for a manage_task call ("Stop <task>"), so the prompt and its
	 *  notification say why agy asks; undefined for any other tool. The request may leave out the input the call's
	 *  tool_call already sent. */
	permissionRow(id: string, rawInput: unknown): RowPatch | undefined {
		const m = manageInput(rawInput) ?? this.calls.get(id)?.manage;
		return m && { name: "manage_task", summary: this.manageSummary(m) };
	}

	/** A tool_call or tool_call_update of agy: remembers the input's command or manage_task arguments (later updates
	 *  may omit the input). Returns the row's name and summary for a manage_task call, which win over agy's titles. */
	onToolUpdate(id: string, rawInput: unknown): RowPatch | undefined {
		let c = this.calls.get(id);
		const raw = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : undefined;
		if (raw) {
			c ??= {};
			if (typeof raw.CommandLine === "string") c.command = raw.CommandLine;
			c.manage = manageInput(raw) ?? c.manage;
			this.calls.set(id, c);
		}
		return c?.manage && { name: "manage_task", summary: this.manageSummary(c.manage) };
	}

	/** An agy tool call ended: a shell command that went to the background starts a task (its row says so instead of
	 *  echoing the command); a manage_task call keeps its name and summary. */
	onToolDone(id: string, kind: string | null | undefined, status: string, summary: string, output: string | undefined): RowPatch | undefined {
		const c = this.calls.get(id);
		this.calls.delete(id);
		if (c?.manage) return { name: "manage_task", summary: this.manageSummary(c.manage) };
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
	}
}
