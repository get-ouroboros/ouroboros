import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { result, Scripted } from "./scripted-query.ts";
import { sign } from "./signature.ts";

const stream = (event: Record<string, unknown>) => ({ type: "stream_event", parent_tool_use_id: null, session_id: "s", event });
const start = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
const delta = (index: number, d: Record<string, unknown>) => stream({ type: "content_block_delta", index, delta: d });
const stop = (index: number) => stream({ type: "content_block_stop", index });
const block = (index: number, kind: string, parts: string[]) => [
	start(index),
	...parts.map((thinking) => delta(index, { type: "thinking_delta", thinking })),
	delta(index, { type: "signature_delta", signature: sign(kind) }),
	stop(index),
];
const usage = { input_tokens: 0, output_tokens: 0 };
const assistant = (content: Record<string, unknown>[], parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, session_id: "s", message: { id: `n${parent}`, model: "claude-opus-5-5", usage, content } });

const run = async (script: Record<string, unknown>[], narration?: "separate" | "live") => {
	const events: AgentEvent[] = [];
	await new Scripted({ narration }, [script]).send("go", (e) => events.push(e));
	return events.filter((e) => e.type === "narration" || e.type === "thinking");
};

test("a streamed narration block is one narration event, not thinking", async () => {
	expect(await run([stream({ type: "message_start", message: { id: "m1" } }), ...block(0, "narration", ["Looking at ", "the file."]), result])).toEqual([{ type: "narration", text: "Looking at the file." }]);
});

test("a streamed thinking block is one thinking event with its whole text", async () => {
	expect(await run([stream({ type: "message_start", message: { id: "m1" } }), ...block(0, "thinking", ["Hmm, ", "let me think."]), result])).toEqual([{ type: "thinking", text: "Hmm, let me think." }]);
});

test("a block cut off before its stop is flushed as thinking", async () => {
	const events = await run([start(0), delta(0, { type: "thinking_delta", thinking: "half" }), result]);
	expect(events).toEqual([{ type: "thinking", text: "half" }]);
});

test("a subagent's narration carries its parentId and its thinking is not shown", async () => {
	const events = await run([
		assistant([{ type: "tool_use", id: "A", name: "Agent", input: { description: "d", prompt: "p", subagent_type: "implementer" } }]),
		assistant([{ type: "thinking", thinking: "Reading the config.", signature: sign("narration") }, { type: "thinking", thinking: "private", signature: sign("thinking") }], "A"),
		result,
	]);
	expect(events).toEqual([{ type: "narration", text: "Reading the config.", parentId: "A" }]);
});

test("the assembled assistant message of a streamed response adds no second narration", async () => {
	const events = await run([
		stream({ type: "message_start", message: { id: "m1" } }),
		...block(0, "narration", ["Checking the tests."]),
		{ ...assistant([{ type: "thinking", thinking: "Checking the tests.", signature: sign("narration") }]), message: { id: "m1", model: "claude-opus-5-5", usage, content: [{ type: "thinking", thinking: "Checking the tests.", signature: sign("narration") }] } },
		result,
	]);
	expect(events).toEqual([{ type: "narration", text: "Checking the tests." }]);
});

test("a top-level message that was not streamed shows its narration but not its thinking", async () => {
	const events = await run([assistant([{ type: "thinking", thinking: "private", signature: sign("thinking") }, { type: "thinking", thinking: "Running the build.", signature: sign("narration") }]), result]);
	expect(events).toEqual([{ type: "narration", text: "Running the build." }]);
});

test("a whitespace-only block emits nothing", async () => {
	expect(await run([stream({ type: "message_start", message: { id: "m1" } }), ...block(0, "narration", ["\n"]), result])).toEqual([]);
});

test("a block left open when a new message starts is flushed before that message's blocks", async () => {
	const events = await run([
		stream({ type: "message_start", message: { id: "m1" } }),
		start(0),
		delta(0, { type: "thinking_delta", thinking: "first" }),
		stream({ type: "message_start", message: { id: "m2" } }),
		...block(0, "thinking", ["second"]),
		result,
	]);
	expect(events).toEqual([{ type: "thinking", text: "first" }, { type: "thinking", text: "second" }]);
});

test("in live mode thinking streams delta by delta and narration is not told apart", async () => {
	const events = await run([stream({ type: "message_start", message: { id: "m1" } }), ...block(0, "thinking", ["Hmm, ", "let me think."]), ...block(1, "narration", ["Looking at the file."]), result], "live");
	expect(events).toEqual([
		{ type: "thinking", text: "Hmm, " },
		{ type: "thinking", text: "let me think." },
		{ type: "thinking", text: "Looking at the file." },
	]);
});

test("in live mode a subagent's narration is still a narration event", async () => {
	const events = await run(
		[
			assistant([{ type: "tool_use", id: "A", name: "Agent", input: { description: "d", prompt: "p", subagent_type: "implementer" } }]),
			assistant([{ type: "thinking", thinking: "Reading the config.", signature: sign("narration") }], "A"),
			result,
		],
		"live",
	);
	expect(events).toEqual([{ type: "narration", text: "Reading the config.", parentId: "A" }]);
});
