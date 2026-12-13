import { describe, expect, mock, test } from "bun:test";

// toolDetails.ts imports CSS modules and the DOM helper; only the pure parser is tested here.
mock.module("../src/toolDetails.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
const { parseManageTask } = await import("../src/toolDetails.ts");

describe("parseManageTask", () => {
	test("a status result with a truncated log", () => {
		const out =
			"Task: c/task-25\nStatus: RUNNING\nLog: file:///Users/x/My%20Dir/task-25.log\nLog output:\n<truncated 972 lines>\npassed (55)\r\n      Tests 466 passed (466)\r\n";
		expect(parseManageTask(out)).toEqual({
			kind: "status",
			taskId: "c/task-25",
			status: "RUNNING",
			logPath: "/Users/x/My Dir/task-25.log",
			truncated: 972,
			log: "passed (55)\n      Tests 466 passed (466)",
		});
	});
	test("a trailing Last progress line leaves the log", () => {
		expect(parseManageTask("Task: c/task-2\nStatus: RUNNING\nLog: file:///x.log\nLog output:\ntick 1\ntick 2\n\nLast progress: 0s ago\n")).toEqual({
			kind: "status",
			taskId: "c/task-2",
			status: "RUNNING",
			logPath: "/x.log",
			log: "tick 1\ntick 2",
			lastProgress: "0s ago",
		});
		expect(parseManageTask("Task: c/task-2\nStatus: RUNNING\nLog output:\n\nLast progress: 3s ago\n")).toEqual({ kind: "status", taskId: "c/task-2", status: "RUNNING", lastProgress: "3s ago" });
	});
	test("list results, empty or with tasks", () => {
		expect(parseManageTask("No background tasks are currently running.")).toEqual({ kind: "list", tasks: [] });
		const out = 'You have 1 background task(s) currently running:\n[{"taskId":"s/task-2","toolName":"run_command","toolSummary":"Sleep 30 seconds","description":"sleep 30","startTime":"2026-12-13T07:05:58Z","logUri":"file:///x/task-2.log"}]';
		expect(parseManageTask(out)).toEqual({
			kind: "list",
			tasks: [{ taskId: "s/task-2", summary: "Sleep 30 seconds", description: "sleep 30", startTime: "2026-12-13T07:05:58Z" }],
		});
		expect(parseManageTask("You have 1 background task(s) currently running:\n[{oops")).toBeUndefined();
	});
	test("a kill of a task that already ended, and a sent input", () => {
		expect(parseManageTask('Task "s/task-2" is not running (status: DONE); nothing to kill.')).toEqual({ kind: "not-running", taskId: "s/task-2", status: "DONE" });
		expect(parseManageTask('Task "s/task-2" cancelled.')).toEqual({ kind: "cancelled", taskId: "s/task-2" });
		expect(parseManageTask('Input sent to task "s/task-2".')).toEqual({ kind: "input-sent", taskId: "s/task-2" });
	});
	test("created/completed lines and an empty log", () => {
		const r = parseManageTask("Created At: 2026-12-06T14:53:33+08:00\nCompleted At: 2026-12-06T14:55:00+08:00\nTask: c/task-1\nStatus: COMPLETED\nLog output:\n");
		expect(r).toMatchObject({ taskId: "c/task-1", status: "COMPLETED", createdAt: "2026-12-06T14:53:33+08:00", completedAt: "2026-12-06T14:55:00+08:00" });
		expect(r?.log).toBeUndefined();
	});
	test("just a task id", () => {
		expect(parseManageTask("Task: c/task-2")).toEqual({ kind: "status", taskId: "c/task-2" });
	});
	test("a kill result", () => {
		expect(parseManageTask('Task "c/task-25" cancelled.')).toEqual({ kind: "cancelled", taskId: "c/task-25" });
	});
	test("empty or unknown output is not parsed", () => {
		expect(parseManageTask("")).toBeUndefined();
		expect(parseManageTask(undefined)).toBeUndefined();
		expect(parseManageTask("something else entirely")).toBeUndefined();
	});
});
