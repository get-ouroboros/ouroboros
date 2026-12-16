// Background tasks of a Claude turn (backgrounded shell commands and subagents, Monitors, workflows): turns the SDK's
// task_* system messages into "task" AgentEvents and says how many are still running, so the turn can stay open
// until they settle.

import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, BackgroundTask, TaskStatus } from "@get-ouroboros/ouroboros-protocol/types";

type System = Extract<SDKMessage, { type: "system" }>;
type TaskEvent = Extract<AgentEvent, { type: "task" }>;

/** The most of a finished task's output file kept on its task event. */
export const TASK_OUTPUT_BYTES = 8 * 1024;

interface Tracked extends BackgroundTask {
	/** Running in the background (a foreground task blocks its tool call and is shown as that tool's row). */
	bg: boolean;
	/** Housekeeping the SDK asks hosts not to show or count as activity. */
	hidden: boolean;
}

/** Task kinds whose output file is the command's own output (worth showing); a subagent's is its transcript. */
const SHELL_KINDS = /bash|shell|monitor/i;

const AGENT_KIND = /agent/i;

/** What the tool call that started a task said: a subagent's type and report, or a shell task's command. */
interface StartInfo {
	type?: string;
	report?: string;
	command?: string;
}

/** The SDK's internal summary for a subagent whose report went to the main agent as a message. */
export const DELIVERED_NOTE = /report was delivered to you as a message/i;
const isDeliveredNote = (s: string | undefined) => !!s && DELIVERED_NOTE.test(s);

export class TaskTracker {
	private tasks = new Map<string, Tracked>();
	/** The SDK's live set of background tasks (background_tasks_changed), without ambient ones; undefined until the
	 *  first such message (older CLIs never send one). */
	private level?: Set<string>;

	constructor(
		private now: () => number = Date.now,
		private readOutput: (file: string) => string | undefined = tailFile,
		/** A subagent task's type and SubagentHandback report, or a shell task's command, if known (a subagent's task
		 *  id is its agent id). */
		private startInfo: (taskId: string, toolId: string | undefined) => StartInfo = () => ({}),
	) {}

	/** The task events a system message produces (none for other messages). */
	handle(msg: System): TaskEvent[] {
		switch (msg.subtype) {
			case "task_started": {
				const prev = this.tasks.get(msg.task_id);
				const t: Tracked = {
					id: msg.task_id,
					status: "running",
					...(msg.task_type && { kind: msg.task_type }),
					description: msg.description || prev?.description || "",
					...(msg.tool_use_id && { toolId: msg.tool_use_id }),
					...this.parentOf(msg.parent_task_id),
					startedAt: this.now(),
					bg: msg.is_backgrounded !== false,
					hidden: !!(msg.skip_transcript || msg.ambient),
				};
				this.tasks.set(t.id, t);
				return this.emit(t);
			}
			case "task_updated": {
				const t = this.tasks.get(msg.task_id);
				if (!t) return [];
				const p = msg.patch;
				if (p.description) t.description = p.description;
				if (p.is_backgrounded) t.bg = true;
				const status = p.status && settled(p.status);
				if (status) {
					t.status = status;
					t.endedAt = p.end_time ?? this.now();
					if (p.error) t.summary = p.error;
				}
				return p.description || p.is_backgrounded || status ? this.emit(t) : [];
			}
			case "task_progress": {
				const t = this.tasks.get(msg.task_id);
				if (!t || t.status !== "running") return [];
				const summary = msg.summary?.trim() || (msg.last_tool_name ? `Using ${msg.last_tool_name}` : undefined);
				if (!summary || summary === t.summary) return [];
				t.summary = summary;
				return this.emit(t);
			}
			case "task_notification": {
				let t = this.tasks.get(msg.task_id);
				if (!t) {
					// Started before we were watching (e.g. a resumed subagent): show it from here on.
					t = { id: msg.task_id, status: "running", description: "", ...(msg.tool_use_id && { toolId: msg.tool_use_id }), bg: true, hidden: !!(msg.skip_transcript || msg.ambient) };
					this.tasks.set(t.id, t);
				}
				t.status = msg.status;
				t.endedAt ??= this.now();
				const said = msg.summary?.trim();
				const note = isDeliveredNote(said);
				if (said) t.summary = note ? undefined : said;
				if (note || AGENT_KIND.test(t.kind ?? "")) {
					// A subagent's report: the SDK's summary is only a note that it was delivered elsewhere.
					t.kind ??= "local_agent";
					const report = this.startInfo(t.id, t.toolId).report?.trim();
					if (report) t.output = report;
				} else if (msg.output_file && (!t.kind || SHELL_KINDS.test(t.kind))) {
					const out = this.readOutput(msg.output_file);
					if (out) t.output = out;
				}
				if (!t.description) t.description = t.summary ?? t.id;
				this.level?.delete(t.id);
				return this.emit(t);
			}
			case "background_tasks_changed": {
				this.level = new Set(msg.tasks.filter((x) => !x.ambient).map((x) => x.task_id));
				const out: TaskEvent[] = [];
				for (const x of msg.tasks) {
					if (x.ambient) continue;
					const t = this.tasks.get(x.task_id);
					if (t && t.status === "running" && !t.bg) {
						// A foreground task moved to the background.
						t.bg = true;
						out.push(...this.emit(t));
					} else if (!t) {
						// Joined the live set before its task_started (or that was missed).
						const n: Tracked = { id: x.task_id, status: "running", kind: x.task_type, description: x.description, ...this.parentOf(x.parent_task_id), startedAt: this.now(), bg: true, hidden: false };
						this.tasks.set(n.id, n);
						out.push(...this.emit(n));
					}
				}
				return out;
			}
			default:
				return [];
		}
	}

	/** A tracked task's description (its command or agent description), if known and not empty. */
	description(id: string): string | undefined {
		return this.tasks.get(id)?.description || undefined;
	}

	/** How many background tasks are still running. The SDK's live set wins when it has sent one, so a missed
	 *  task_notification cannot keep a turn open forever. */
	running(): number {
		if (this.level) return this.level.size;
		let n = 0;
		for (const t of this.tasks.values()) if (t.bg && !t.hidden && t.status === "running") n++;
		return n;
	}

	/** The turn is over: every task still shown as running is reported stopped (closing the query ends it). */
	abandon(): TaskEvent[] {
		const out: TaskEvent[] = [];
		for (const t of this.tasks.values())
			if (t.status === "running") {
				t.status = "stopped";
				t.endedAt = this.now();
				out.push(...this.emit(t));
			}
		return out;
	}

	private parentOf(parentTask: string | undefined): { parentId?: string } {
		const toolId = parentTask ? this.tasks.get(parentTask)?.toolId : undefined;
		return toolId ? { parentId: toolId } : {};
	}

	private emit(t: Tracked): TaskEvent[] {
		if (!t.bg || t.hidden) return [];
		const { type, command } = this.startInfo(t.id, t.toolId);
		if (type && !t.subagentType && AGENT_KIND.test(t.kind ?? "")) t.subagentType = type;
		if (command) t.command = command;
		const { bg: _b, hidden: _h, ...task } = t;
		return [{ type: "task", ...task }];
	}
}

function settled(s: "pending" | "running" | "completed" | "failed" | "killed" | "paused"): TaskStatus | undefined {
	return s === "completed" || s === "failed" ? s : s === "killed" ? "stopped" : undefined;
}

/** The last TASK_OUTPUT_BYTES of a file as text; undefined when it can't be read or is empty. */
export function tailFile(file: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const size = fstatSync(fd).size;
		const len = Math.min(size, TASK_OUTPUT_BYTES);
		const buf = Buffer.alloc(len);
		readSync(fd, buf, 0, len, size - len);
		let text = buf.toString("utf8");
		if (size > len) text = `…${text.slice(text.indexOf("\n") + 1)}`;
		return text.trim() ? text : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
