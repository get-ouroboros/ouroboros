// Parser for what Claude's TaskStop tool returns (a JSON confirmation, or a <tool_use_error> line). Pure; lenient about
// wrappers: the page may see the JSON pretty-printed, and the error with or without its tag or an "Error: " prefix.

export type TaskStopResult =
	| { kind: "stopped"; taskId: string; taskType?: string; command?: string }
	| { kind: "not-running"; taskId: string; status: string }
	| { kind: "not-found"; taskId?: string };

/** Claude's tools that stop a background task: TaskStop, and the older KillShell / KillBash. */
export const isTaskStopTool = (name?: string): boolean => !!name && /^(taskstop|killshell|killbash)$/i.test(name);

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** The tool's output as a result; undefined when it is neither a confirmation nor a known error. */
export function parseTaskStop(output: string | undefined): TaskStopResult | undefined {
	let text = output?.trim();
	if (!text) return undefined;
	if (text.startsWith("{")) {
		try {
			const o = JSON.parse(text) as Record<string, unknown>;
			const taskId = str(o.task_id) ?? str(o.shell_id);
			if (o && typeof o === "object" && taskId && o.error === undefined) {
				const taskType = str(o.task_type);
				const command = str(o.command);
				return { kind: "stopped", taskId, ...(taskType && { taskType }), ...(command && { command }) };
			}
		} catch {
			// not JSON after all: fall through to the text forms
		}
	}
	text = text
		.replace(/^<tool_use_error>\s*/i, "")
		.replace(/\s*<\/tool_use_error>$/i, "")
		.replace(/^error:\s*/i, "")
		.trim();
	const stopped = /^Successfully stopped task:\s*(\S+)(?:\s+\(([\s\S]*)\))?$/.exec(text);
	if (stopped) return { kind: "stopped", taskId: stopped[1]!, ...(stopped[2] && { command: stopped[2] }) };
	const idle = /^Task (\S+) is not running \(status:\s*([^)]+?)\s*\)/i.exec(text);
	if (idle) return { kind: "not-running", taskId: idle[1]!, status: idle[2]!.toLowerCase() };
	const missing = /^No (?:task|shell|background shell) found(?: with ID:?\s*(\S+))?/i.exec(text);
	if (missing) return { kind: "not-found", ...(missing[1] && { taskId: missing[1] }) };
	return undefined;
}

/** A row's one-line summary: "Stop <first line of the command, cut to ~100 chars>", else "Stop <task id>". */
export function taskStopSummary(result: { taskId?: string; command?: string } | undefined): string {
	const first = result?.command?.split("\n").find((l) => l.trim())?.replace(/\s+/g, " ").trim();
	const what = first ? (first.length > 100 ? `${first.slice(0, 99)}…` : first) : result?.taskId;
	return what ? `Stop ${what}` : "Stop";
}
