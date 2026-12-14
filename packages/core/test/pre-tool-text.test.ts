import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { result, Scripted } from "./scripted-query.ts";

const stream = (event: Record<string, unknown>) => ({ type: "stream_event", parent_tool_use_id: null, session_id: "s", event });
const msgStart = (id: string) => stream({ type: "message_start", message: { id } });
const msgStop = stream({ type: "message_stop" });
const textBlock = (index: number, ...parts: string[]) => [
	stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } }),
	...parts.map((text) => stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
	stream({ type: "content_block_stop", index }),
];
const toolStart = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "tool_use", id: "T", name: "Bash", input: {} } });
const usage = { input_tokens: 0, output_tokens: 0 };
const toolMessage = (id: string) => ({ type: "assistant", parent_tool_use_id: null, session_id: "s", message: { id, model: "claude-opus-5-5", usage, content: [{ type: "tool_use", id: "T", name: "Bash", input: { command: "ls" } }] } });

const run = async (script: Record<string, unknown>[], preToolText?: "text" | "narration") => {
	const events: AgentEvent[] = [];
	const turn = await new Scripted({ preToolText }, [script]).send("go", (e) => events.push(e));
	return { turn, events: events.filter((e) => e.type === "text" || e.type === "narration" || e.type === "tool") };
};
const kinds = (events: AgentEvent[]) => events.map((e) => (e.type === "tool" ? "tool" : `${e.type}:${"text" in e ? e.text : ""}`));

const withTool = [msgStart("m1"), ...textBlock(0, "Let me ", "look."), toolStart(1), toolMessage("m1"), msgStop];

test("text before a tool call is one narration event ahead of the tool event, not text", async () => {
	const { turn, events } = await run([...withTool, result], "narration");
	expect(kinds(events)).toEqual(["narration:Let me look.", "tool"]);
	expect(turn.text).toBe("");
});

test("a message's stop reason alone marks its text as narration", async () => {
	const { turn, events } = await run([msgStart("m1"), ...textBlock(0, "Looking."), stream({ type: "message_delta", delta: { stop_reason: "tool_use" } }), msgStop, result], "narration");
	expect(kinds(events)).toEqual(["narration:Looking."]);
	expect(turn.text).toBe("");
});

test("a tool call in the assembled assistant message flushes the held text first", async () => {
	const { events } = await run([msgStart("m1"), ...textBlock(0, "Looking."), toolMessage("m1"), result], "narration");
	expect(kinds(events)).toEqual(["narration:Looking.", "tool"]);
});

test("a text-only message gives the same text as the default mode", async () => {
	const script = [msgStart("m1"), ...textBlock(0, "Hel", "lo"), ...textBlock(1, "there"), msgStop, result];
	const held = await run(script, "narration");
	const live = await run(script);
	expect(held.turn.text).toBe("Hello\n\nthere");
	expect(held.turn.text).toBe(live.turn.text);
	expect(held.events.map((e) => ("text" in e ? e.text : "")).join("")).toBe(live.events.map((e) => ("text" in e ? e.text : "")).join(""));
	expect(held.events.every((e) => e.type === "text")).toBe(true);
});

test("pre-tool text then a final answer gives narration then text", async () => {
	const { turn, events } = await run([...withTool, msgStart("m2"), ...textBlock(0, "Done."), msgStop, result], "narration");
	expect(kinds(events)).toEqual(["narration:Let me look.", "tool", "text:Done."]);
	expect(turn.text).toBe("Done.");
});

test("text left held when the stream ends without message_stop is emitted as text", async () => {
	const { turn, events } = await run([msgStart("m1"), ...textBlock(0, "cut off"), result], "narration");
	expect(kinds(events)).toEqual(["text:cut off"]);
	expect(turn.text).toBe("cut off");
});

test("held text is emitted as text when a new message starts", async () => {
	const { turn } = await run([msgStart("m1"), ...textBlock(0, "one"), msgStart("m2"), ...textBlock(0, "two"), msgStop, result], "narration");
	expect(turn.text).toBe("one\n\ntwo");
});

test("whitespace-only text before a tool emits nothing", async () => {
	const { events } = await run([msgStart("m1"), ...textBlock(0, "\n"), toolStart(1), toolMessage("m1"), msgStop, result], "narration");
	expect(kinds(events)).toEqual(["tool"]);
});

test("the default mode streams text live and emits no narration", async () => {
	const { turn, events } = await run([...withTool, result]);
	expect(kinds(events)).toEqual(["text:Let me ", "text:look.", "tool"]);
	expect(turn.text).toBe("Let me look.");
});

const serverToolStart = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "server_tool_use", id: "S", name: "web_search", input: {} } });
const serverResultStart = (index: number) => stream({ type: "content_block_start", index, content_block: { type: "web_search_tool_result", tool_use_id: "S", content: [] } });
const whole = (content: Record<string, unknown>[], stop_reason: string | null = null, id = "w1") => ({ type: "assistant", parent_tool_use_id: null, session_id: "s", message: { id, model: "claude-opus-5-5", usage, stop_reason, content } });

test("in a streamed response, the answer after a server tool's result is text, the prose before it narration", async () => {
	const { turn, events } = await run(
		[msgStart("m1"), ...textBlock(0, "Searching."), serverToolStart(1), serverResultStart(2), ...textBlock(3, "The answer is 42."), stream({ type: "message_delta", delta: { stop_reason: "end_turn" } }), msgStop, result],
		"narration",
	);
	expect(kinds(events)).toEqual(["narration:Searching.", "text:The answer is 42."]);
	expect(turn.text).toBe("The answer is 42.");
});

test("an assembled server-tool block arriving before the answer streams does not turn the answer into narration", async () => {
	const { turn, events } = await run(
		[msgStart("m1"), serverToolStart(0), whole([{ type: "server_tool_use", id: "S", name: "web_search", input: {} }], null, "m1"), serverResultStart(1), ...textBlock(2, "Found it."), msgStop, result],
		"narration",
	);
	expect(kinds(events)).toEqual(["text:Found it."]);
	expect(turn.text).toBe("Found it.");
});

test("in a response that was not streamed, text before a server tool is narration and the answer after it text", async () => {
	const { turn, events } = await run(
		[
			whole(
				[
					{ type: "text", text: "Searching." },
					{ type: "server_tool_use", id: "S", name: "web_search", input: {} },
					{ type: "web_search_tool_result", tool_use_id: "S", content: [] },
					{ type: "text", text: "The answer is 42." },
				],
				"end_turn",
			),
			result,
		],
		"narration",
	);
	expect(kinds(events)).toEqual(["narration:Searching.", "text:The answer is 42."]);
	expect(turn.text).toBe("The answer is 42.");
});

test("in a response that was not streamed, text before a tool call is narration", async () => {
	const { turn, events } = await run([whole([{ type: "text", text: "Let me look." }, { type: "tool_use", id: "T", name: "Bash", input: { command: "ls" } }], "tool_use"), result], "narration");
	expect(kinds(events)).toEqual(["narration:Let me look.", "tool"]);
	expect(turn.text).toBe("");
});

test("a response that was not streamed and stopped for a tool has all its text as narration", async () => {
	const { turn, events } = await run([whole([{ type: "text", text: "Looking." }], "tool_use"), result], "narration");
	expect(kinds(events)).toEqual(["narration:Looking."]);
	expect(turn.text).toBe("");
});
