import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describeCron, formatSeconds, parseScheduleInput } from "@get-ouroboros/ouroboros-protocol/schedule";

/** What a manage_task call asks for: a list of the tasks, one task's status, stop or input, or an action this code does
 *  not know (`name` as agy wrote it; its result is not looked up). */
export type Manage =
	| { action: "list" }
	| { action: "status" | "kill" | "send_input"; taskId: string }
	| { action: "other"; name: string; taskId: string };

const DESC_MAX = 80;
/** How much older than its call a manage_task step file may be (agy can write it just before the call reaches us). */
const RESULT_SLACK_MS = 1000;

/** A task's name for a row: a command's first line, cut short. */
function firstLine(text: string): string {
	const first = text.trim().split("\n")[0]!.trim();
	return first.length > DESC_MAX ? `${first.slice(0, DESC_MAX - 1)}…` : first;
}

interface ToolCall {
	name?: string;
	args?: { CommandLine?: string; toolSummary?: string };
}

/** Whether a step file's text is the result of this manage_task call. */
function matches(m: Manage, out: string): boolean {
	if (m.action === "list") return /^No background tasks are currently running\.\s*$/.test(out) || /^You have \d+ background task\(s\) currently running:\n\[/.test(out);
	if (m.action === "other") return false;
	if (m.action === "status") return out.startsWith(`Task: ${m.taskId}\n`);
	if (m.action === "send_input") return out.startsWith(`Input sent to task "${m.taskId}"`);
	// "Task "<id>" cancelled." or "Task "<id>" is not running (status: DONE); nothing to kill."
	return out.startsWith(`Task "${m.taskId}" `);
}

/** The files agy keeps for a session under `brain/<sid>/.system_generated`: its transcript (to name tasks) and the
 *  step files holding the results of manage_task calls. */
export class AgySessionFiles {
	/** Names read from transcripts, by task ref. */
	private described = new Map<string, string>();
	/** Step dirs already given to a call ("<sid>/<n>"), so a task checked twice shows two results. */
	private claimed = new Set<string>();

	constructor(private home: () => string) {}

	systemDir(sid: string): string {
		return join(this.home(), ".gemini", "antigravity-cli", "brain", sid, ".system_generated");
	}

	/** A background task's name from the session transcript (`logs/transcript_full.jsonl`). Task N is the result of the
	 *  tool call at step N, and a planner response at step P puts call i's result at step P+1+i: so the call is the last
	 *  planner response before N, at index N-P-1. A rewind can repeat step indexes, so the planner line must also come
	 *  before the (latest) line of step N that names the task (`task id: <ref>`). Its own `toolSummary` names it, else its command. */
	taskName(ref: string): string | undefined {
		const cached = this.described.get(ref);
		if (cached) return cached;
		const m = /^([\w-]+)\/task-(\d+)$/.exec(ref);
		if (!m) return undefined;
		const n = Number(m[2]);
		let text: string;
		try {
			text = readFileSync(join(this.systemDir(m[1]!), "logs", "transcript_full.jsonl"), "utf8");
		} catch {
			return undefined;
		}
		const lines = text.split("\n");
		const at = lines.findLastIndex((l) => l.startsWith(`{"step_index":${n},`) && l.includes(`task id: ${ref}`));
		if (at < 0) return undefined;
		let planner: { step: number; line: string } | undefined;
		for (const line of lines.slice(0, at)) {
			const s = /^\{"step_index":(\d+),/.exec(line);
			if (s && Number(s[1]) < n && line.includes('"PLANNER_RESPONSE"')) planner = { step: Number(s[1]), line };
		}
		if (!planner) return undefined;
		let call: ToolCall | undefined;
		try {
			call = (JSON.parse(planner.line) as { tool_calls?: ToolCall[] }).tool_calls?.[n - planner.step - 1];
		} catch {}
		if (!call) return undefined;
		let desc: string | undefined;
		if (call.name === "schedule") {
			const sch = parseScheduleInput(call.args);
			desc = sch?.kind === "timer" ? `timer (${formatSeconds(sch.seconds)})` : sch?.kind === "cron" ? `schedule (${describeCron(sch.cron) ?? sch.cron})` : "schedule";
		} else desc = call.args?.toolSummary?.trim() ? firstLine(call.args.toolSummary) : call.args?.CommandLine?.trim() ? firstLine(call.args.CommandLine) : undefined;
		if (!desc) return undefined;
		this.described.set(ref, desc);
		return desc;
	}

	/** The result agy wrote for a manage_task call: the newest step dir's output.txt that has the shape of this call's
	 *  result and that no earlier call took, and was not written long before `since` (when the call arrived). Claims
	 *  the step it returns. */
	takeResult(m: Manage, sid: string, since: number): string | undefined {
		if (!/^[\w-]+$/.test(sid)) return undefined;
		const dir = join(this.systemDir(sid), "steps");
		let steps: number[];
		try {
			steps = readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).toSorted((a, b) => b - a);
		} catch {
			return undefined;
		}
		for (const n of steps) {
			const key = `${sid}/${n}`;
			if (this.claimed.has(key)) continue;
			let out: string;
			try {
				const file = join(dir, String(n), "output.txt");
				// A step older than the call is an earlier call's result. Not a reason to stop: after a rewind a stale
				// higher-numbered step can sit above a fresh lower-numbered one.
				if (statSync(file).mtimeMs < since - RESULT_SLACK_MS) continue;
				out = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			if (matches(m, out)) {
				this.claimed.add(key);
				return out;
			}
		}
		return undefined;
	}
}
