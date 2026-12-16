import { expect, test } from "bun:test";
import { isTaskStopTool, parseTaskStop, taskStopSummary } from "../src/taskStop.ts";

const OK = { message: "Successfully stopped task: bm0 (/p/grade-loop.sh)", task_id: "bm0", task_type: "local_bash", command: "/p/grade-loop.sh" };

test("parses a success, compact or pretty-printed", () => {
	const want = { kind: "stopped", taskId: "bm0", taskType: "local_bash", command: "/p/grade-loop.sh" };
	expect(parseTaskStop(JSON.stringify(OK))).toEqual(want as never);
	expect(parseTaskStop(JSON.stringify(OK, null, 2))).toEqual(want as never);
});

test("parses the plain-text success", () => {
	expect(parseTaskStop("Successfully stopped task: ab1 (sleep 5)")).toEqual({ kind: "stopped", taskId: "ab1", command: "sleep 5" });
});

test("parses errors with or without wrapper and prefix", () => {
	const e = { kind: "not-running", taskId: "bax", status: "completed" };
	expect(parseTaskStop("<tool_use_error>Task bax is not running (status: completed)</tool_use_error>")).toEqual(e as never);
	expect(parseTaskStop("Error: Task bax is not running (status: completed)")).toEqual(e as never);
	expect(parseTaskStop("No task found with ID: xyz")).toEqual({ kind: "not-found", taskId: "xyz" });
	expect(parseTaskStop("<tool_use_error>No task found with ID: xyz</tool_use_error>")).toEqual({ kind: "not-found", taskId: "xyz" });
});

test("undefined for anything else", () => {
	expect(parseTaskStop(undefined)).toBeUndefined();
	expect(parseTaskStop("boom")).toBeUndefined();
	expect(parseTaskStop("{}")).toBeUndefined();
	expect(parseTaskStop(JSON.stringify({ task_id: "t1", error: "Permission denied" }))).toBeUndefined();
});

test("summary uses the command's first line, else the id", () => {
	expect(taskStopSummary({ taskId: "a", command: "\ncat <<EOF\nx\nEOF" })).toBe("Stop cat <<EOF");
	expect(taskStopSummary({ taskId: "a", command: "x".repeat(300) }).length).toBeLessThanOrEqual(105);
	expect(taskStopSummary({ taskId: "a" })).toBe("Stop a");
	expect(taskStopSummary(undefined)).toBe("Stop");
});

test("isTaskStopTool names TaskStop, KillShell and KillBash", () => {
	for (const n of ["TaskStop", "KillShell", "KillBash", "taskstop"]) expect(isTaskStopTool(n)).toBe(true);
	for (const n of [undefined, "", "Task", "TaskOutput", "Bash"]) expect(isTaskStopTool(n)).toBe(false);
});
