import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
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
