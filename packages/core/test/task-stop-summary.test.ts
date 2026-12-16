import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { result, Scripted } from "./scripted-query.ts";

const call = (id: string, input: Record<string, unknown>, name = "TaskStop") => ({
	type: "assistant",
	parent_tool_use_id: null,
	session_id: "s",
	message: { id: `m-${id}`, model: "claude-opus-5-5", content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (id: string, text: string, isError = false) => ({
	type: "user",
	parent_tool_use_id: null,
	session_id: "s",
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text }] }] },
});
const started = (task_id: string, description: string) => ({ type: "system", subtype: "task_started", task_id, description, task_type: "local_bash", uuid: "u", session_id: "s" });

async function run(msgs: Record<string, unknown>[]) {
	const b = new Scripted({}, [[...msgs, result]]);
	const events: AgentEvent[] = [];
	await b.send("go", (e) => events.push(e));
	const tools = events.filter((e) => e.type === "tool" && e.id === "T1") as { status: string; summary?: string }[];
	return { first: tools[0], last: tools[tools.length - 1] };
}

const OK = JSON.stringify({ message: "Successfully stopped task: t1 (sleep 99)", task_id: "t1", task_type: "local_bash", command: "sleep 99\nfoo" });

test("an unknown task shows its id, and the result names the command", async () => {
	const { first, last } = await run([call("T1", { task_id: "t1" }), toolResult("T1", OK)]);
	expect(first?.summary).toBe("Stop t1");
	expect(last?.summary).toBe("Stop sleep 99");
});

test("a tracked task shows its description at call time", async () => {
	const { first } = await run([started("t1", "watch the logs"), call("T1", { task_id: "t1" }), { type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "killed" }, uuid: "u2", session_id: "s" }]);
	expect(first?.summary).toBe("Stop watch the logs");
});

test("a failed stop keeps the id summary", async () => {
	const { last } = await run([call("T1", { shell_id: "t9" }), toolResult("T1", "<tool_use_error>Task t9 is not running (status: completed)</tool_use_error>", true)]);
	expect(last?.status).toBe("failed");
	expect(last?.summary).toBe("Stop t9");
});

test("a result without a command keeps the tracked description", async () => {
	const bare = JSON.stringify({ message: "Successfully stopped task: t1", task_id: "t1", task_type: "local_agent" });
	const { first, last } = await run([started("t1", "watch the logs"), call("T1", { task_id: "t1" }), toolResult("T1", bare), { type: "system", subtype: "task_updated", task_id: "t1", patch: { status: "killed" }, uuid: "u2", session_id: "s" }]);
	expect(first?.summary).toBe("Stop watch the logs");
	expect(last?.summary).toBe("Stop watch the logs");
});

test("KillShell gets the same summaries", async () => {
	const { first, last } = await run([call("T1", { shell_id: "t1" }, "KillShell"), toolResult("T1", OK)]);
	expect(first?.summary).toBe("Stop t1");
	expect(last?.summary).toBe("Stop sleep 99");
});
