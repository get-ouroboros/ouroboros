import { expect, test } from "bun:test";
import { ApiUsageTracker, type ApiUsage } from "../src/api-usage.ts";
import { result, Scripted } from "./scripted-query.ts";

const stream = (event: Record<string, unknown>, parent: string | null = null) => ({ type: "stream_event", parent_tool_use_id: parent, session_id: "s", event });
const msgStart = (id: string, usage: Record<string, number>, parent: string | null = null) =>
	stream({ type: "message_start", message: { id, model: "claude-opus-5-5", usage: { output_tokens: 1, ...usage } } }, parent);
const msgDelta = (output: number, parent: string | null = null) => stream({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } }, parent);
const msgStop = (parent: string | null = null) => stream({ type: "message_stop" }, parent);
const assistant = (id: string, usage: Record<string, number>, content: Record<string, unknown>[], parent: string | null = null, model = "claude-opus-5-5") => ({
	type: "assistant",
	parent_tool_use_id: parent,
	session_id: "s",
	message: { id, model, usage, content },
});
const text = (t: string) => ({ type: "text", text: t });

const run = async (script: Record<string, unknown>[], onApiUsage?: (u: ApiUsage) => void) => {
	const seen: ApiUsage[] = [];
	await new Scripted({ onApiUsage: (u) => (seen.push(u), onApiUsage?.(u)) }, [script]).send("go", () => {});
	return seen;
};

test("several assistant messages for one streamed response report once, with its final output count", async () => {
	const seen = await run([
		msgStart("m1", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100 }),
		assistant("m1", { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 100 }, [{ type: "thinking", thinking: "x", signature: "" }]),
		assistant("m1", { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 100 }, [text("hi")]),
		msgDelta(42),
		msgStop(),
		result,
	]);
	expect(seen).toEqual([{ model: "claude-opus-5-5", input: 10, output: 42, cacheWrite: 5, cacheRead: 100 }]);
});

test("assistant messages without stream events are deduplicated by id and reported at the turn's end", async () => {
	const seen = await run([
		assistant("a", { input_tokens: 3, output_tokens: 2 }, [text("one")]),
		assistant("a", { input_tokens: 3, output_tokens: 7 }, [text("two")]),
		assistant("b", { input_tokens: 4, output_tokens: 9 }, [text("three")]),
		result,
	]);
	expect(seen.map((u) => [u.input, u.output])).toEqual([[3, 7], [4, 9]]);
});

test("a subagent's response is reported with its parentId", async () => {
	const seen = await run([
		assistant("m1", { input_tokens: 1, output_tokens: 1 }, [{ type: "tool_use", id: "A", name: "Agent", input: { description: "d", prompt: "p", subagent_type: "implementer" } }]),
		assistant("s1", { input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 7 }, [text("sub")], "A", "claude-haiku-5-5"),
		result,
	]);
	expect(seen).toEqual([
		{ model: "claude-opus-5-5", input: 1, output: 1, cacheWrite: 0, cacheRead: 0 },
		{ model: "claude-haiku-5-5", input: 20, output: 30, cacheWrite: 0, cacheRead: 7, parentId: "A" },
	]);
});

test("a streamed subagent response reports once, keyed by its parent", async () => {
	const seen = await run([msgStart("s1", { input_tokens: 2 }, "A"), msgStart("m1", { input_tokens: 5 }), msgDelta(8, "A"), msgStop("A"), msgDelta(6), msgStop(), result]);
	expect(seen.map((u) => [u.parentId, u.input, u.output])).toEqual([["A", 2, 8], [undefined, 5, 6]]);
});

test("a response cut off mid-stream is reported with what is known, once", async () => {
	const seen = await run([msgStart("m1", { input_tokens: 10 }), assistant("m1", { input_tokens: 10, output_tokens: 3 }, [text("hal")]), result]);
	expect(seen).toEqual([{ model: "claude-opus-5-5", input: 10, output: 3, cacheWrite: 0, cacheRead: 0 }]);
});

test("a retried response reports the abandoned one and the retry separately", async () => {
	const seen = await run([msgStart("m1", { input_tokens: 10 }), msgStart("m2", { input_tokens: 10 }), msgDelta(5), msgStop(), result]);
	expect(seen.map((u) => u.output)).toEqual([1, 5]);
});

test("a late assistant message does not report a finished streamed response again", async () => {
	const seen = await run([msgStart("m1", { input_tokens: 10 }), msgDelta(5), msgStop(), assistant("m1", { input_tokens: 10, output_tokens: 1 }, [text("x")]), result]);
	expect(seen).toHaveLength(1);
});

test("a throwing callback does not break the turn or later reports", async () => {
	let calls = 0;
	const seen = await run([assistant("a", { output_tokens: 1 }, [text("one")]), assistant("b", { output_tokens: 2 }, [text("two")]), result], () => {
		calls++;
		throw new Error("boom");
	});
	expect(seen).toHaveLength(2);
	expect(calls).toBe(2);
});

test("a synthetic error reply is not a response", () => {
	const seen: ApiUsage[] = [];
	const t = new ApiUsageTracker((u) => seen.push(u)).startQuery();
	t.assistant({ id: "e", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } }, null);
	t.flush();
	expect(seen).toEqual([]);
});

test("the tracker reports a streamed response of a query outside a backend", () => {
	const seen: ApiUsage[] = [];
	const t = new ApiUsageTracker((u) => seen.push(u)).startQuery();
	t.stream({ type: "message_start", message: { id: "t", model: "claude-haiku-5-5", usage: { input_tokens: 50, output_tokens: 1 } } }, null);
	t.stream({ type: "message_delta", usage: { output_tokens: 6 } }, null);
	t.stream({ type: "message_stop" }, null);
	t.flush();
	expect(seen).toEqual([{ model: "claude-haiku-5-5", input: 50, output: 6, cacheWrite: 0, cacheRead: 0 }]);
});

const mu = (inputTokens: number, outputTokens: number, extra: Record<string, number> = {}, model = "claude-opus-5-5") => ({
	[model]: { inputTokens, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, ...extra },
});
const res = (modelUsage: Record<string, unknown>) => ({ ...result, modelUsage });
const resp = (id: string, input: number, output: number) => [msgStart(id, { input_tokens: input }), msgDelta(output), msgStop()];
const turns = async (scripts: Record<string, unknown>[][], extra: Record<string, unknown> = {}) => {
	const seen: ApiUsage[][] = [];
	const n = scripts.length;
	const b = new Scripted({ onApiUsage: (u) => seen.at(-1)!.push(u), ...extra }, scripts);
	for (let i = 0; i < n; i++) {
		seen.push([]);
		await b.send("go", () => {}).catch(() => {});
	}
	return seen;
};

test("usage the stream did not show is reported once per model as unattributed", async () => {
	const [seen] = await turns([[...resp("m1", 10, 5), res(mu(1253, 40, { cacheReadInputTokens: 9 }))]]);
	expect(seen).toEqual([
		{ model: "claude-opus-5-5", input: 10, output: 5, cacheWrite: 0, cacheRead: 0 },
		{ model: "claude-opus-5-5", input: 1243, output: 35, cacheWrite: 0, cacheRead: 9, unattributed: true },
	]);
});

test("nothing extra is reported when the stream accounts for everything", async () => {
	const [seen] = await turns([[...resp("m1", 10, 5), res(mu(10, 5))]]);
	expect(seen).toHaveLength(1);
});

test("a restored first result subtracts the session's earlier totals", async () => {
	const [, second] = await turns([[...resp("m1", 10, 5), res(mu(100, 5))], [...resp("m2", 10, 5), res(mu(130, 12))]]);
	expect(second!.filter((u) => u.unattributed)).toEqual([{ model: "claude-opus-5-5", input: 20, output: 2, cacheWrite: 0, cacheRead: 0, unattributed: true }]);
});

test("a first result that was not restored is not undercounted even when bigger than the last turn in every field", async () => {
	// Turn 2 alone: 300 input, 40 output, 100 cache reads, of which 10/5/90 were shown: its cache reads sit below turn 1's
	// 80 + 90 reported, so reading the totals as restored would go negative.
	const cached = (id: string, cacheRead: number, output: number) => [msgStart(id, { input_tokens: 10, cache_read_input_tokens: cacheRead }), msgDelta(output), msgStop()];
	const [, second] = await turns([
		[...cached("m1", 80, 5), res(mu(100, 5, { cacheReadInputTokens: 80 }))],
		[...cached("m2", 90, 5), res(mu(300, 40, { cacheReadInputTokens: 100 }))],
	]);
	expect(second!.filter((u) => u.unattributed)).toEqual([{ model: "claude-opus-5-5", input: 290, output: 35, cacheWrite: 0, cacheRead: 10, unattributed: true }]);
});

// A result that leaves the turn open: a steer is still queued, so send() keeps reading.
const open = (modelUsage: Record<string, unknown>) => ({ ...res(modelUsage), user_message_uuid: undefined, queued_turn_count: 1 });

test("a second result within one query is cumulative over the first", async () => {
	const [seen] = await turns([[...resp("m1", 10, 5), open(mu(100, 20)), ...resp("m2", 10, 5), res(mu(130, 27))]]);
	expect(seen!.filter((u) => u.unattributed).map((u) => [u.input, u.output])).toEqual([
		[90, 15],
		[20, 2],
	]);
});

test("a result with zeroed counts leaves the baselines alone, so a later restored result does not re-report earlier turns", async () => {
	const [, second, third] = await turns([
		[...resp("m1", 10, 5), res(mu(100, 20))],
		[...resp("m2", 10, 5), { ...res({}), is_error: true, subtype: "error_during_execution", errors: ["x"] }],
		[...resp("m3", 10, 5), res(mu(140, 37))],
	]);
	expect(second!.filter((u) => u.unattributed)).toEqual([]);
	// Restored over turn 1's totals, minus what both later turns reported: 140-100-20 and 37-20-10.
	expect(third!.filter((u) => u.unattributed)).toEqual([{ model: "claude-opus-5-5", input: 20, output: 7, cacheWrite: 0, cacheRead: 0, unattributed: true }]);
});

test("totals that dropped a model of the baseline are not read as restored", async () => {
	const seen: ApiUsage[] = [];
	const t = new ApiUsageTracker((u) => seen.push(u));
	t.startQuery().result({ ...mu(10, 5), ...mu(100, 20, {}, "claude-haiku-5-5") });
	seen.length = 0;
	// Opus alone, and above turn 1's opus: read as restored it would be 40/5, but haiku missing means a fresh
	// process, so opus' counts are all new.
	t.startQuery().result(mu(50, 10));
	expect(seen).toEqual([{ model: "claude-opus-5-5", input: 50, output: 10, cacheWrite: 0, cacheRead: 0, unattributed: true }]);
});

test("a cancelled query winding down does not touch the next query's responses", () => {
	const seen: ApiUsage[] = [];
	const t = new ApiUsageTracker((u) => seen.push(u));
	const q1 = t.startQuery();
	q1.assistant({ id: "a", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1 } }, null);
	const q2 = t.startQuery();
	q2.stream({ type: "message_start", message: { id: "b", model: "claude-opus-5-5", usage: { input_tokens: 20, output_tokens: 1 } } }, null);
	// The first query ends late: it reports its own response, not the second one's half-streamed one.
	q1.flush();
	expect(seen).toEqual([{ model: "claude-opus-5-5", input: 10, output: 1, cacheWrite: 0, cacheRead: 0 }]);
	q2.stream({ type: "message_delta", usage: { output_tokens: 9 } }, null);
	q2.stream({ type: "message_stop" }, null);
	expect(seen.at(-1)).toEqual({ model: "claude-opus-5-5", input: 20, output: 9, cacheWrite: 0, cacheRead: 0 });
});

test("an unknown baseline reports a plausible first result and skips one that looks restored", async () => {
	// Plausible: the remainder has no cache counts beyond the reported ones.
	const [plausible] = await turns([[...resp("m1", 10, 5), res(mu(200, 30))]], { resumeSessionId: "s" });
	expect(plausible!.filter((u) => u.unattributed)).toEqual([{ model: "claude-opus-5-5", input: 190, output: 25, cacheWrite: 0, cacheRead: 0, unattributed: true }]);
	// Restored-looking: earlier turns' cache reads are in the totals.
	const [restored] = await turns([[...resp("m1", 10, 5), res(mu(5000, 500, { cacheReadInputTokens: 90000 }))]], { resumeSessionId: "s" });
	expect(restored!.filter((u) => u.unattributed)).toEqual([]);
});

test("a turn cancelled before its result is caught up by that result, which still arrives in the same query", async () => {
	const seen: ApiUsage[] = [];
	const b = new Scripted({ onApiUsage: (u) => seen.push(u) });
	const turn = b.send("go", () => {});
	await b.ready;
	b.q!.push(...resp("m1", 10, 5));
	await new Promise((r) => setTimeout(r, 20));
	await b.interrupt();
	expect((await turn).stopReason).toBe("cancelled");
	expect(seen.filter((u) => u.unattributed)).toEqual([]);
	// The CLI winds the turn down with its result, whose totals include what the stream did not show.
	b.q!.push(res(mu(100, 20)));
	await new Promise((r) => setTimeout(r, 20));
	expect(seen.filter((u) => u.unattributed).map((u) => [u.input, u.output])).toEqual([[90, 15]]);
});
