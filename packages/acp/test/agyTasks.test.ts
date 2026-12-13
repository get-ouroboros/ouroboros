import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { AgySessionFiles } from "../src/agyFiles.ts";
import { AgyTaskTracker, isBackgrounded, parseTaskMessage } from "../src/agyTasks.ts";

const msg = (content: string, extra: object = {}) => ({
	sender: "c/task-25",
	renderDetails: { messageTitle: "Run checks" },
	content,
	sourceMetadata: { tool: { toolCall: { id: "call_1", name: "run_command" } } },
	...extra,
});

test("isBackgrounded", () => {
	expect(isBackgrounded("```\npnpm tsc --noEmit && pnpm lint\n```")).toBe(true);
	expect(isBackgrounded("Command exited with code 0.\n```\nx\n```")).toBe(false);
	expect(isBackgrounded("hello")).toBe(false);
	expect(isBackgrounded(undefined)).toBe(false);
});

test("parseTaskMessage", () => {
	expect(parseTaskMessage(msg('Task id "c/task-25" was canceled with result:\nTool execution was canceled\nLog: file:///x'))).toMatchObject({ toolCallId: "call_1", ref: "c/task-25", status: "stopped", summary: "Run checks" });
	expect(parseTaskMessage(msg('Task id "c/task-25" finished with result:\nCommand exited with code 0.\nok'))).toMatchObject({ status: "completed", output: "Command exited with code 0.\nok" });
	expect(parseTaskMessage(msg('Task id "c/task-25" finished with result:\nCommand exited with code 2.'))?.status).toBe("failed");
	expect(parseTaskMessage(msg('Task id "c/task-25" finished with result:\n' + "x".repeat(20000)))?.output?.length).toBeLessThan(8100);
	expect(parseTaskMessage({ content: "[Notice] hi" })).toBeUndefined();
});

let home: string | undefined;
afterEach(() => {
	if (home) rmSync(home, { recursive: true, force: true });
	home = undefined;
});

function setup() {
	home = mkdtempSync(join(tmpdir(), "agy-tasks-"));
	const dir = join(home, ".gemini/antigravity-cli/brain/s1/.system_generated/messages");
	const events: AgentEvent[] = [];
	const t = new AgyTaskTracker(() => "s1", () => home!);
	t.setEmit((e) => events.push(e));
	return { dir, events, t };
}

test("tracks a task to completion from its message file", () => {
	const { dir, events, t } = setup();
	t.start("call_1", "Run checks", "pnpm lint");
	t.poll(); // missing dir is fine
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ type: "task", id: "call_1", toolId: "call_1", kind: "local_bash", command: "pnpm lint", status: "running", detached: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "a.json"), JSON.stringify({ content: "[Notice] other" }));
	writeFileSync(join(dir, "b.json"), JSON.stringify(msg('Task id "c/task-25" finished with result:\nCommand exited with code 1.')));
	t.poll();
	t.poll();
	expect(events).toHaveLength(2);
	expect(events[1]).toMatchObject({ type: "task", id: "call_1", status: "failed", ref: "c/task-25", summary: "Run checks", description: "Run checks", detached: true });
	t.stopAll();
	expect(events).toHaveLength(2);
});

test("restart notice stops running tasks", () => {
	const { dir, events, t } = setup();
	t.start("call_1", "A", undefined);
	t.start("call_2", "B", undefined);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "n.json"), JSON.stringify({ sender: "system", content: "[Notice] All your subagents and background tasks have been stopped due to server restart" }));
	t.poll();
	expect(events.slice(2).map((e) => (e as { status: string }).status)).toEqual(["stopped", "stopped"]);
	t.stopAll();
});

test("a restart notice from before the task started (a resumed conversation's) is ignored", () => {
	const { dir, events, t } = setup();
	t.start("call_1", "A", undefined);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "old.json"), JSON.stringify({ sender: "system", timestamp: "2020-01-01T00:00:00Z", content: "[Notice] All your subagents and background tasks have been stopped due to server restart" }));
	t.poll();
	expect(events).toHaveLength(1);
	t.stopAll();
});

test("onToolUpdate/onToolDone: remembered input starts a task; manage_task rows keep their name and summary", () => {
	const { events, t } = setup();
	expect(t.onToolUpdate("x1", { CommandLine: "pnpm test" })).toBeUndefined();
	expect(t.onToolUpdate("x1", undefined)).toBeUndefined();
	expect(t.onToolDone("x1", "execute", "completed", "Run tests", "```\npnpm test\n```")).toEqual({ output: "Continues in the background as a task." });
	expect(events[0]).toMatchObject({ id: "x1", command: "pnpm test", status: "running" });
	expect(t.onToolDone("x2", "execute", "completed", "ls", "Command exited with code 0.")).toBeUndefined();
	expect(t.onToolUpdate("m1", { Action: "Kill", TaskId: "c/task-3" })).toEqual({ name: "manage_task", summary: "Stop task-3" });
	expect(t.onToolUpdate("m1", undefined)).toEqual({ name: "manage_task", summary: "Stop task-3" });
	expect(t.onToolDone("m1", "other", "completed", "manage_task", 'Task "c/task-3" cancelled.')).toEqual({ name: "manage_task", summary: "Stop task-3" });
	t.stopAll();
});

test("permissionRow: a manage_task request gets the row's name and summary; other tools none", () => {
	const { t } = setup();
	expect(t.permissionRow("m1", { Action: "status", TaskId: "c/task-3" })).toEqual({ name: "manage_task", summary: "Check task-3" });
	expect(t.permissionRow("x1", { CommandLine: "ls" })).toBeUndefined();
	expect(t.permissionRow("x2", undefined)).toBeUndefined();
	// A request that leaves out the input the tool_call sent.
	t.onToolUpdate("m2", { Action: "Kill", TaskId: "c/task-4" });
	expect(t.permissionRow("m2", undefined)).toEqual({ name: "manage_task", summary: "Stop task-4" });
});

test("stopAll ends running tasks", () => {
	const { events, t } = setup();
	t.start("call_1", "A", undefined);
	t.stopAll();
	expect(events[1]).toMatchObject({ status: "stopped", summary: "Ended with the agy session" });
});

function brain(sid = "s1") {
	home = mkdtempSync(join(tmpdir(), "agy-tasks-"));
	const sys = join(home, ".gemini/antigravity-cli/brain", sid, ".system_generated");
	mkdirSync(join(sys, "logs"), { recursive: true });
	const step = (n: number, out: string) => {
		mkdirSync(join(sys, "steps", String(n)), { recursive: true });
		writeFileSync(join(sys, "steps", String(n), "output.txt"), out);
	};
	const events: AgentEvent[] = [];
	const t = new AgyTaskTracker(() => sid, () => home!);
	t.setEmit((e) => events.push(e));
	return { sys, step, events, t };
}

const cmd = "for i in 1 2 3; do echo tick $i; sleep 1; done";
const planner = (step: number, calls: object[]) => ({ step_index: step, type: "PLANNER_RESPONSE", tool_calls: calls });
const run = (CommandLine: string, toolSummary: string) => ({ name: "run_command", args: { CommandLine, toolSummary } });
const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n");
const made = (step: number, ref: string) => ({ step_index: step, type: "GENERIC", content: `Command running in the background, task id: s1/${ref}` });
const transcript = jsonl([
	planner(1, [run(cmd, "Background tick loop")]),
	made(2, "task-2"),
	planner(5, [{ name: "schedule", args: { DurationSeconds: 3, Prompt: "check" } }]),
	made(6, "task-6"),
	planner(7, [{ name: "schedule", args: { CronExpression: "* * * * *", Prompt: "check" } }, { name: "schedule", args: { DurationSeconds: "90", Prompt: "x" } }, { name: "schedule", args: { Prompt: "x" } }]),
	made(8, "task-8"),
	made(9, "task-9"),
	made(10, "task-10"),
	planner(44, [run("sleep 30", "First sleep"), run("sleep 30", "Second sleep")]),
	made(45, "task-45"),
	made(46, "task-46"),
	planner(47, [run("echo hi", ""), run("line one\nline two", "")]),
	made(48, "task-48"),
	made(49, "task-49"),
]);

test("names a task by position in the transcript: the call's toolSummary, its command, or a timer", () => {
	const { sys, t } = brain();
	writeFileSync(join(sys, "logs/transcript_full.jsonl"), transcript);
	expect(t.permissionRow("a", { Action: "kill", TaskId: "s1/task-2" })).toMatchObject({ summary: "Stop Background tick loop" });
	expect(t.onToolUpdate("m", { Action: "status", TaskId: "s1/task-2" })).toMatchObject({ summary: "Check on Background tick loop" });
	expect(t.onToolUpdate("m2", { Action: "status", TaskId: "s1/task-6" })?.summary).toBe("Check on timer (3 s)");
	expect(t.onToolUpdate("c1", { Action: "status", TaskId: "s1/task-8" })?.summary).toBe("Check on schedule (every minute)");
	expect(t.onToolUpdate("c2", { Action: "status", TaskId: "s1/task-9" })?.summary).toBe("Check on timer (1 min 30 s)");
	expect(t.onToolUpdate("c3", { Action: "status", TaskId: "s1/task-10" })?.summary).toBe("Check on schedule");
	// planner 44 with calls 0 and 1: results at steps 45 and 46, though both ran the same command
	expect(t.onToolUpdate("m3", { Action: "status", TaskId: "s1/task-45" })?.summary).toBe("Check on First sleep");
	expect(t.onToolUpdate("m4", { Action: "status", TaskId: "s1/task-46" })?.summary).toBe("Check on Second sleep");
	// no summary: the command's first line
	expect(t.onToolUpdate("m5", { Action: "status", TaskId: "s1/task-48" })?.summary).toBe("Check on echo hi");
	expect(t.onToolUpdate("m6", { Action: "status", TaskId: "s1/task-49" })?.summary).toBe("Check on line one");
	// no planner before it, or no call at that position
	expect(t.onToolUpdate("m7", { Action: "status", TaskId: "s1/task-1" })?.summary).toBe("Check task-1");
	expect(t.onToolUpdate("m8", { Action: "status", TaskId: "s1/task-60" })?.summary).toBe("Check task-60");
	t.stopAll();
});

test("a rewound transcript: the planner must come before the line naming the task", () => {
	const { sys } = brain();
	writeFileSync(join(sys, "logs/transcript_full.jsonl"), jsonl([planner(69, [run("make build", "Build it")]), made(70, "task-70"), planner(69, [{ name: "view_file", args: {} }])]));
	const f = new AgySessionFiles(() => home!);
	expect(f.taskName("s1/task-70")).toBe("Build it");
	// no line naming the task: no name
	expect(f.taskName("s1/task-71")).toBeUndefined();
});

test("a rewound transcript: a step-N line that doesn't name the task is skipped, and the latest line naming it wins", () => {
	const { sys } = brain();
	const plain = { step_index: 70, type: "GENERIC", content: "Read README.md" };
	writeFileSync(
		join(sys, "logs/transcript_full.jsonl"),
		jsonl([planner(69, [{ name: "view_file", args: {} }]), plain, planner(69, [run("make build", "Build it")]), made(70, "task-70"), planner(79, [run("old", "Old task")]), made(80, "task-80"), planner(79, [run("bun test", "Run tests")]), made(80, "task-80")]),
	);
	const f = new AgySessionFiles(() => home!);
	expect(f.taskName("s1/task-70")).toBe("Build it");
	expect(f.taskName("s1/task-80")).toBe("Run tests");
});

test("a rewind after the task: a later step-N line that doesn't name it doesn't rename it", () => {
	const { sys } = brain();
	writeFileSync(
		join(sys, "logs/transcript_full.jsonl"),
		jsonl([planner(69, [run("make build", "Build it")]), made(70, "task-70"), planner(69, [{ name: "view_file", args: { toolSummary: "Read README" } }]), { step_index: 70, type: "GENERIC", content: "Read README.md" }]),
	);
	expect(new AgySessionFiles(() => home!).taskName("s1/task-70")).toBe("Build it");
});

test("a blank summary and a command starting with a blank line still give a name", () => {
	const { sys } = brain();
	writeFileSync(join(sys, "logs/transcript_full.jsonl"), jsonl([planner(1, [run("\nmake build", " ")]), made(2, "task-2"), planner(3, [run("\n", "")]), made(4, "task-4")]));
	const f = new AgySessionFiles(() => home!);
	expect(f.taskName("s1/task-2")).toBe("make build");
	expect(f.taskName("s1/task-4")).toBeUndefined();
});

test("AgySessionFiles.taskName caches only a successful lookup", () => {
	const { sys } = brain();
	const f = new AgySessionFiles(() => home!);
	expect(f.taskName("s1/task-2")).toBeUndefined();
	writeFileSync(join(sys, "logs/transcript_full.jsonl"), transcript);
	expect(f.taskName("s1/task-2")).toBe("Background tick loop");
	writeFileSync(join(sys, "logs/transcript_full.jsonl"), "");
	expect(f.taskName("s1/task-2")).toBe("Background tick loop");
	expect(f.taskName("nonsense")).toBeUndefined();
});

test("AgySessionFiles.takeResult: each action matches only its own result shape", () => {
	const { step } = brain();
	const f = new AgySessionFiles(() => home!);
	const st = "Task: s1/task-2\nStatus: RUNNING\n";
	const killed = 'Task "s1/task-2" cancelled.';
	const none = "No background tasks are currently running.";
	const some = 'You have 1 background task(s) currently running:\n[{"taskId":"s1/task-2"}]';
	step(3, st);
	step(4, killed);
	step(5, some);
	step(6, none);
	step(7, 'Task "s1/task-9" is not running (status: DONE); nothing to kill.');
	step(8, 'Input sent to task "s1/task-2".');
	const now = Date.now();
	expect(f.takeResult({ action: "kill", taskId: "s1/task-9" }, "s1", now)).toContain("nothing to kill");
	expect(f.takeResult({ action: "send_input", taskId: "s1/task-2" }, "s1", now)).toContain("Input sent");
	expect(f.takeResult({ action: "other", name: "x", taskId: "s1/task-2" }, "s1", now)).toBeUndefined();
	expect(f.takeResult({ action: "kill", taskId: "s1/task-2" }, "s1", now)).toBe(killed);
	expect(f.takeResult({ action: "status", taskId: "s1/task-2" }, "s1", now)).toBe(st);
	expect(f.takeResult({ action: "status", taskId: "s1/task-2" }, "s1", now)).toBeUndefined();
	expect(f.takeResult({ action: "status", taskId: "s1/task-3" }, "s1", now)).toBeUndefined();
	expect(f.takeResult({ action: "list" }, "s1", now)).toBe(none);
	expect(f.takeResult({ action: "list" }, "s1", now)).toBe(some);
	expect(f.takeResult({ action: "list" }, "s1", now)).toBeUndefined();
});

test("AgySessionFiles.takeResult ignores a step file older than the call minus the slack", () => {
	const { step, sys } = brain();
	const f = new AgySessionFiles(() => home!);
	step(3, "Task: s1/task-2\nStatus: RUNNING\n");
	const old = new Date(Date.now() - 60_000);
	utimesSync(join(sys, "steps/3/output.txt"), old, old);
	expect(f.takeResult({ action: "status", taskId: "s1/task-2" }, "s1", Date.now())).toBeUndefined();
	expect(f.takeResult({ action: "status", taskId: "s1/task-2" }, "s1", old.getTime())).toBe("Task: s1/task-2\nStatus: RUNNING\n");
});

test("after a rewind, a stale higher-numbered step doesn't hide a fresh lower-numbered result", () => {
	const { step, sys } = brain();
	const f = new AgySessionFiles(() => home!);
	step(9, "Task: s1/task-2\nStatus: RUNNING\nstale\n");
	const old = new Date(Date.now() - 60_000);
	utimesSync(join(sys, "steps/9/output.txt"), old, old);
	step(5, "Task: s1/task-2\nStatus: DONE\n");
	expect(f.takeResult({ action: "status", taskId: "s1/task-2" }, "s1", Date.now())).toBe("Task: s1/task-2\nStatus: DONE\n");
});

test("a manage_task call takes the newest unclaimed step about its task; two checks get different steps", () => {
	const { step, t, events } = brain();
	step(3, "Task: s1/task-2\nStatus: RUNNING\nLog output:\ntick 1\n");
	step(5, "Command exited with code 0.");
	step(7, "Task: s1/task-4\nStatus: RUNNING\n");
	t.onToolUpdate("m1", { Action: "status", TaskId: "s1/task-2" });
	expect(t.onToolDone("m1", "other", "completed", "x", undefined)?.output).toBe("Task: s1/task-2\nStatus: RUNNING\nLog output:\ntick 1\n");
	step(9, "Task: s1/task-2\nStatus: RUNNING\nLog output:\ntick 1\ntick 2\n");
	t.onToolUpdate("m2", { Action: "status", TaskId: "s1/task-2" });
	expect(t.onToolDone("m2", "other", "completed", "x", undefined)?.output).toContain("tick 2");
	step(11, 'Task "s1/task-2" cancelled.');
	t.onToolUpdate("m3", { Action: "kill", TaskId: "s1/task-2" });
	expect(t.onToolDone("m3", "other", "completed", "x", undefined)?.output).toBe('Task "s1/task-2" cancelled.');
	expect(events).toHaveLength(0);
	t.stopAll();
});

test("a result that arrives after the call completed is sent as a later event; none found sends nothing", async () => {
	const { step, t, events } = brain();
	t.onToolUpdate("m1", { Action: "status", TaskId: "s1/task-2" });
	expect(t.onToolDone("m1", "other", "completed", "x", undefined)?.output).toBeUndefined();
	setTimeout(() => step(3, "Task: s1/task-2\nStatus: COMPLETED\n"), 100);
	await new Promise((r) => setTimeout(r, 500));
	expect(events).toEqual([{ type: "tool", id: "m1", name: "manage_task", summary: "Check task-2", status: "completed", output: "Task: s1/task-2\nStatus: COMPLETED\n" }]);
	t.onToolUpdate("m2", { Action: "status", TaskId: "s1/task-7" });
	t.onToolDone("m2", "other", "completed", "x", undefined);
	t.stopAll(); // cancels the pending lookup
	step(9, "Task: s1/task-7\nStatus: COMPLETED\n");
	await new Promise((r) => setTimeout(r, 400));
	expect(events).toHaveLength(1);
});

test("a result that never comes: the watcher gives up after its wait and sends nothing", async () => {
	home = mkdtempSync(join(tmpdir(), "agy-tasks-"));
	const events: AgentEvent[] = [];
	const t = new AgyTaskTracker(() => "s1", () => home!, { waitMs: 150, pollMs: 20 });
	t.setEmit((e) => events.push(e));
	t.onToolUpdate("m1", { Action: "status", TaskId: "s1/task-2" });
	t.onToolDone("m1", "other", "completed", "x", undefined);
	expect((t as any).lookups.size).toBe(1);
	await new Promise((r) => setTimeout(r, 400));
	expect((t as any).lookups.size).toBe(0);
	// a file that shows up now is not sent
	const dir = join(home, ".gemini/antigravity-cli/brain/s1/.system_generated/steps/3");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "output.txt"), "Task: s1/task-2\nStatus: RUNNING\n");
	await new Promise((r) => setTimeout(r, 100));
	expect(events).toHaveLength(0);
});

test("a status and a kill of one task each get their own file, whatever order they were written in", () => {
	const { step, t } = brain();
	step(3, 'Task "s1/task-2" cancelled.');
	step(4, "Task: s1/task-2\nStatus: RUNNING\n");
	t.onToolUpdate("a", { Action: "status", TaskId: "s1/task-2" });
	t.onToolUpdate("b", { Action: "kill", TaskId: "s1/task-2" });
	expect(t.onToolDone("a", "other", "completed", "x", undefined)?.output).toBe("Task: s1/task-2\nStatus: RUNNING\n");
	expect(t.onToolDone("b", "other", "completed", "x", undefined)?.output).toBe('Task "s1/task-2" cancelled.');
});

test("the list action: a row of its own, its result taken at once or after a moment", async () => {
	const { step, t, events } = brain();
	expect(t.permissionRow("p", { Action: "list" })).toEqual({ name: "manage_task", summary: "List background tasks" });
	expect(t.onToolUpdate("l1", { Action: "list" })).toEqual({ name: "manage_task", summary: "List background tasks" });
	step(3, "Task: s1/task-2\nStatus: RUNNING\n"); // not a list result
	step(4, "No background tasks are currently running.");
	expect(t.onToolDone("l1", "other", "completed", "x", undefined)).toEqual({ name: "manage_task", summary: "List background tasks", output: "No background tasks are currently running." });
	step(5, "You have 1 background task(s) currently running:\n[]");
	t.onToolUpdate("l2", { Action: "list" });
	expect(t.onToolDone("l2", "other", "completed", "x", undefined)?.output).toContain("You have 1 background");
	t.onToolUpdate("l3", { Action: "LIST" });
	t.onToolDone("l3", "other", "completed", "x", undefined);
	const out = 'You have 1 background task(s) currently running:\n[{"taskId":"s1/task-2"}]';
	setTimeout(() => step(6, out), 60);
	await new Promise((r) => setTimeout(r, 500));
	expect(events).toEqual([{ type: "tool", id: "l3", name: "manage_task", summary: "List background tasks", status: "completed", output: out }]);
	// an unknown action without a TaskId is not a manage call
	expect(t.onToolUpdate("u", { Action: "frobnicate" })).toBeUndefined();
	expect(t.onToolUpdate("u2", { Action: "frobnicate", TaskId: "s1/task-2" })?.summary).toBe("frobnicate task-2");
	expect(t.onToolDone("u2", "other", "completed", "x", undefined)?.output).toBeUndefined();
	expect((t as any).lookups.size).toBe(0);
	expect(t.onToolUpdate("si", { Action: "send_input", TaskId: "s1/task-2", Input: "hello\n" })?.summary).toBe("Send input to task-2");
	t.stopAll();
});
