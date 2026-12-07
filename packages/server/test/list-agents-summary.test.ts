import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { result, Scripted } from "./scripted-query.ts";

const call = (id: string, input: Record<string, unknown>) => ({
	type: "assistant",
	parent_tool_use_id: null,
	session_id: "s",
	message: { id: `m-${id}`, model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: "ListAgents", input }] },
});
const toolResult = (id: string, text: string, isError = false) => ({
	type: "user",
	parent_tool_use_id: null,
	session_id: "s",
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text }] }] },
});

const LISTING = `This session is me [aaa111] — the name other sessions use to message it.

Peer sessions (2):
  a [b1]  ·  interactive  ·  busy  ·  started 1m ago
  c [d2]  ·  interactive  ·  idle  ·  started 2m ago`;

/** Runs one ListAgents call with `input`; returns its first (started) and last (completed) tool events. */
async function run(input: Record<string, unknown>, text?: string, isError = false) {
	const b = new Scripted({}, [[call("L1", input), ...(text === undefined ? [] : [toolResult("L1", text, isError)]), result]]);
	const events: AgentEvent[] = [];
	await b.send("go", (e) => events.push(e));
	const tools = events.filter((e) => e.type === "tool" && e.id === "L1") as { status: string; summary?: string }[];
	return { started: tools[0], completed: tools[tools.length - 1] };
}

test("ListAgents starts with an empty summary and completes with a peer count", async () => {
	const { started, completed } = await run({}, LISTING);
	expect(started?.summary).toBe("");
	expect(completed?.summary).toBe("2 peer sessions · 1 busy");
});

test("ListAgents with a cursor starts with 'next page'", async () => {
	const { started } = await run({ cursor: "xyz" });
	expect(started?.summary).toBe("next page");
});

test("a failed ListAgents result keeps the start summary", async () => {
	const { completed } = await run({}, LISTING, true);
	expect(completed?.status).toBe("failed");
	expect(completed?.summary).toBe("");
});

test("a ListAgents result that isn't a listing keeps the start summary", async () => {
	const { completed } = await run({}, "Failed to list agents:\nconnection refused");
	expect(completed?.summary).toBe("");
});
