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
