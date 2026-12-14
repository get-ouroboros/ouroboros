import { expect, test } from "bun:test";
import type { BackendKind, OutstandingQuestion } from "@get-ouroboros/ouroboros-protocol/types";
import { CANCELLED_SHOWN_TEXT, CANCELLED_TEXT, NOT_CANCELLED_TEXT, QUEUED_TEXT, QUESTION_TOOL, questionTools } from "../src/backends/question-tool.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import { FakeBackend, noTs } from "./fake-backend.ts";

const hookCall = (tool_use_id: string, question: string) =>
	({ hook_event_name: "PreToolUse", tool_name: QUESTION_TOOL, tool_use_id, tool_input: { question }, agent_id: "a1", agent_type: "implementer" }) as never;
const signal = { signal: new AbortController().signal };

test("submit_question queues the question with its subagent and tells the agent to carry on", async () => {
	const got: Omit<OutstandingQuestion, "role">[] = [];
	const t = questionTools((q) => `oq${got.push(q)}`, () => false);
	const call = (args: { question: string; context?: string; assumption?: string; options?: string[] }, extra: unknown) =>
		t.tool.handler({ context: undefined, assumption: undefined, options: undefined, ...args }, extra);
	await t.hook(hookCall("toolu_1", "Use tabs?"), "toolu_1", signal);
	const r = await call(
		{ question: " Use tabs? ", context: "", assumption: " Use tabs ", options: ["yes", " ", "no"] },
		{ _meta: { "claudecode/toolUseId": "toolu_1" } },
	);
	expect(r).toEqual({ content: [{ type: "text", text: QUEUED_TEXT("oq1") }] });
	// No tool_use id: matched by the trimmed question.
	await t.hook(hookCall("toolu_2", " Which db? "), "toolu_2", signal);
	await call({ question: "Which db?", assumption: " " }, {});
	// No hook note: the session's own agent. An option repeating the assumption is dropped.
	await call({ question: "Mine?", assumption: "Use Postgres", options: [" use postgres ", "Use SQLite"] }, {});
	expect(got).toEqual([
		{ question: "Use tabs?", assumption: "Use tabs", options: ["yes", "no"], subagent: "implementer" },
		{ question: "Which db?", subagent: "implementer" },
		{ question: "Mine?", assumption: "Use Postgres", options: ["Use SQLite"] },
	]);
	expect((await call({ question: "  " }, {})).isError).toBe(true);
	expect(got.length).toBe(3);
});

test("cancel_question withdraws a queued question by id and errors on an unknown or empty id", async () => {
	const live = new Set<string>();
	const t = questionTools((_q) => (live.add("oq_x1"), "oq_x1"), (id) => (live.delete(id) ? "queued" : false));
	const r = await t.tool.handler({ question: "Q?", context: undefined, assumption: undefined, options: undefined }, {});
	expect((r.content[0] as { text: string }).text).toContain("id: oq_x1");
	expect(await t.cancelTool.handler({ id: " oq_x1 " }, {})).toEqual({ content: [{ type: "text", text: CANCELLED_TEXT }] });
	for (const id of ["oq_x1", "", "  "]) {
		expect(await t.cancelTool.handler({ id }, {})).toEqual({ content: [{ type: "text", text: NOT_CANCELLED_TEXT }], isError: true });
	}
	expect((await questionTools(() => "oq1", () => false).cancelTool.handler({ id: "oq1" }, {})).isError).toBe(true);
});

/** A builder that can rewind (for edit): a checkpoint is how many prompts it had. */
class RewindBackend extends FakeBackend {
	checkpoint() {
		return String(this.prompts.length);
	}
	async rewind(cp: string) {
		this.prompts.splice(Number(cp));
	}
}

/** events: a restored transcript. */
function setup(o: { events?: SessionEvent[]; historyLimit?: number } = {}) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, b) => {
			const fake = new (b.role === "builder" ? RewindBackend : FakeBackend)(kind, b.role, b.model, b.effort, [], b);
			created.push(fake);
			return fake;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		...(o.events && { restore: { events: o.events } }),
		...(o.historyLimit && { historyLimit: o.historyLimit }),
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events };
}

const ask = (b: FakeBackend, question: string, subagent?: string) =>
	b.opts!.outstandingQuestions!.submit({ question, role: b.role, ...(subagent && { subagent }) });
const cancelQ = (b: FakeBackend, id: string) => b.opts!.outstandingQuestions!.cancel(id);
/** Ids the questions of a block went out with, in order. */
const qIds = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "outstanding-questions" ? e.questions.map((q) => q.id!) : []));

test("questions asked in a plain turn are emitted when the turn ends, then cleared", async () => {
	const { session, builder, events } = setup();
	builder.replies = [async () => {
		ask(builder, "Which db?");
		expect(events.some((e) => e.type === "outstanding-questions")).toBe(false);
		return { text: "ok", stopReason: "end_turn" };
	}, "again"];
	await session.chat("builder", "go");
	const out = events.filter((e) => e.type === "outstanding-questions");
	expect(out).toEqual([{ type: "outstanding-questions", role: "builder", questions: [{ id: expect.any(String), question: "Which db?", role: "builder" }], id: "o1" }]);
	expect(session.history().map(noTs)).toContainEqual(out[0]!);
	await session.chat("builder", "more");
	expect(events.filter((e) => e.type === "outstanding-questions").length).toBe(1);
});

test("questions asked during a loop wait for the whole loop to end", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = [async () => (ask(builder, "Q1"), { text: "built", stopReason: "end_turn" })];
	simplifier.replies = [async () => {
		ask(simplifier, "Q2", "Explore");
		expect(events.some((e) => e.type === "outstanding-questions")).toBe(false);
		return { text: "no suggestions", stopReason: "end_turn" };
	}];
	await session.startLoop("make it");
	const out = events.filter((e) => e.type === "outstanding-questions");
	expect(events.findIndex((e) => e.type === "outstanding-questions")).toBeGreaterThan(events.findIndex((e) => e.type === "loop-end"));
	expect(out).toEqual([
		{ type: "outstanding-questions", role: "builder", questions: [{ id: expect.any(String), question: "Q1", role: "builder" }], id: "o1" },
		{ type: "outstanding-questions", role: "simplifier", questions: [{ id: expect.any(String), question: "Q2", role: "simplifier", subagent: "Explore" }], id: "o2" },
	]);
});

test("resolveOutstanding emits outstanding-resolved once and ignores unknown ids or the wrong pane", async () => {
	const { session, builder, events } = setup();
	builder.replies = [async () => (ask(builder, "Which db?"), { text: "ok", stopReason: "end_turn" })];
	await session.chat("builder", "go");
	const resolved = () => events.filter((e) => e.type === "outstanding-resolved");
	session.resolveOutstanding("builder", "o99", false);
	session.resolveOutstanding("simplifier", "o1", false);
	expect(resolved()).toEqual([]);
	session.resolveOutstanding("builder", "o1", false);
	session.resolveOutstanding("builder", "o1", true);
	expect(resolved()).toEqual([{ type: "outstanding-resolved", role: "builder", id: "o1", answered: false }]);
	expect(session.history().map(noTs)).toContainEqual(resolved()[0]!);
});

const outIds = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "outstanding-questions" ? [e.id] : []));

test("a restored session continues ids past its outstanding blocks and resolutions, and can resolve an open one", async () => {
	const { session, builder, events } = setup({
		events: [
			{ type: "outstanding-questions", role: "builder", questions: [{ question: "Old?", role: "builder" }], id: "o2" },
			// Its block was trimmed from the log; only the resolution is left.
			{ type: "outstanding-resolved", role: "builder", id: "o5", answered: true },
		],
	});
	builder.replies = [async () => (ask(builder, "New?"), { text: "ok", stopReason: "end_turn" })];
	await session.chat("builder", "go");
	expect(outIds(events)).toEqual(["o6"]);
	session.resolveOutstanding("builder", "o6", false);
	session.resolveOutstanding("builder", "o2", true);
	expect(events.filter((e) => e.type === "outstanding-resolved").map((e) => (e as { id: string }).id)).toEqual(["o6", "o2"]);
});

test("editing a later message keeps the resolution of a block above it and drops blocks below it", async () => {
	const { session, builder } = setup();
	builder.replies = [async () => (ask(builder, "Q1"), { text: "ok", stopReason: "end_turn" }), async () => (ask(builder, "Q2"), { text: "ok", stopReason: "end_turn" }), "ok", "ok"];
	await session.chat("builder", "go");
	await session.chat("builder", "my answer"); // asks Q2: block o2 after the message
	session.resolveOutstanding("builder", "o1", true); // resolved after the message, as Send answers does
	const msg = session.history().find((e) => e.type === "user" && e.text === "my answer");
	if (msg?.type !== "user" || msg.source !== "chat" || !msg.mid) throw new Error("not editable");
	await session.edit("builder", msg.mid, "edited");
	const h = session.history();
	expect(outIds(h)).toEqual(["o1"]);
	expect(h.map(noTs)).toContainEqual({ type: "outstanding-resolved", role: "builder", id: "o1", answered: true });
	// The dropped block can no longer be resolved.
	session.resolveOutstanding("builder", "o2", false);
	expect(session.history().some((e) => e.type === "outstanding-resolved" && e.id === "o2")).toBe(false);
});

test("a block trimmed from the history can still be resolved from a tab showing it", async () => {
	const { session, builder, events } = setup({ historyLimit: 5 });
	builder.replies = [async () => (ask(builder, "Q1"), { text: "ok", stopReason: "end_turn" }), "a", "b", "c"];
	await session.chat("builder", "go");
	for (const t of ["one", "two", "three"]) await session.chat("builder", t);
	expect(outIds(session.history())).toEqual([]);
	session.resolveOutstanding("builder", "o1", false);
	expect(events).toContainEqual({ type: "outstanding-resolved", role: "builder", id: "o1", answered: false });
});

test("/clear drops the questions its pane queued but couldn't show yet", async () => {
	const { session, builder, simplifier, events } = setup();
	simplifier.replies = ["hang"];
	const side = session.chat("simplifier", "think");
	builder.replies = [async () => {
		ask(builder, "Which db?");
		return { text: "ok", stopReason: "end_turn" };
	}];
	// The simplifier still works, so the builder's question waits.
	await session.chat("builder", "go");
	expect(events.some((e) => e.type === "outstanding-questions")).toBe(false);
	await session.chat("builder", "/clear");
	await simplifier.interrupt();
	await side;
	expect(events.some((e) => e.type === "outstanding-questions")).toBe(false);
});


test("a question cancelled before the turn ends is not emitted, and an all-cancelled turn emits no block", async () => {
	const { session, builder, events } = setup();
	builder.replies = [async () => {
		const a = ask(builder, "Q1");
		ask(builder, "Q2");
		expect(cancelQ(builder, a)).toBe("queued");
		expect(cancelQ(builder, a)).toBe(false);
		return { text: "ok", stopReason: "end_turn" };
	}, async () => {
		expect(cancelQ(builder, ask(builder, "Q3"))).toBe("queued");
		return { text: "ok", stopReason: "end_turn" };
	}];
	await session.chat("builder", "go");
	expect(events.filter((e) => e.type === "outstanding-questions")).toEqual([
		{ type: "outstanding-questions", role: "builder", questions: [{ id: expect.any(String), question: "Q2", role: "builder" }], id: "o1" },
	]);
	await session.chat("builder", "again");
	expect(events.filter((e) => e.type === "outstanding-questions").length).toBe(1);
});

test("a question already shown is withdrawn from its block rather than the queue", async () => {
	const { session, builder } = setup();
	let id = "";
	builder.replies = [async () => ((id = ask(builder, "Q1")), { text: "ok", stopReason: "end_turn" })];
	await session.chat("builder", "go");
	expect(cancelQ(builder, id)).toBe("shown");
	expect(cancelQ(builder, id)).toBe(false);
});

test("another pane cannot cancel a question", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = [async () => {
		expect(cancelQ(simplifier, ask(builder, "Q1"))).toBe(false);
		return { text: "ok", stopReason: "end_turn" };
	}];
	await session.chat("builder", "go");
	expect(events.filter((e) => e.type === "outstanding-questions").length).toBe(1);
});

const oq = (id: string) => ({ id, question: id, role: "builder" as const });

/** A builder turn that asks the given questions; returns the block and the questions' ids. */
async function shown(...qs: string[]) {
	const t = setup();
	t.builder.replies = [async () => (qs.forEach((q) => ask(t.builder, q)), { text: "ok", stopReason: "end_turn" })];
	await t.session.chat("builder", "go");
	return { ...t, ids: qIds(t.events) };
}
const withdrawn = (events: SessionEvent[]) => events.filter((e) => e.type === "outstanding-withdrawn");

test("a question in a shown block can be withdrawn once; the event is logged", async () => {
	const { session, builder, events, ids } = await shown("Q1", "Q2");
	expect(ids.length).toBe(2);
	expect(cancelQ(builder, ids[0]!)).toBe("shown");
	expect(cancelQ(builder, ids[0]!)).toBe(false);
	expect(withdrawn(events)).toEqual([{ type: "outstanding-withdrawn", role: "builder", id: "o1", question: ids[0]! }]);
	expect(session.history().map(noTs)).toContainEqual(withdrawn(events)[0]!);
	// The block stays open: it can still be resolved.
	session.resolveOutstanding("builder", "o1", true);
	expect(events.filter((e) => e.type === "outstanding-resolved").length).toBe(1);
});

test("a shown question can't be withdrawn by another pane, or after the block was answered or dismissed", async () => {
	const { session, builder, simplifier, events, ids } = await shown("Q1");
	expect(cancelQ(simplifier, ids[0]!)).toBe(false);
	expect(cancelQ(builder, "oq_nope")).toBe(false);
	session.resolveOutstanding("builder", "o1", false);
	expect(cancelQ(builder, ids[0]!)).toBe(false);
	expect(withdrawn(events)).toEqual([]);
});

test("withdrawing every question closes the block: resolving it is then a no-op", async () => {
	const { session, builder, events, ids } = await shown("Q1", "Q2");
	for (const id of ids) expect(cancelQ(builder, id)).toBe("shown");
	session.resolveOutstanding("builder", "o1", true);
	expect(events.some((e) => e.type === "outstanding-resolved")).toBe(false);
	expect(withdrawn(events).length).toBe(2);
});

test("a restored session rebuilds which questions of an open block can still be withdrawn", async () => {
	const { builder, events, session } = setup({
		events: [
			{ type: "outstanding-questions", role: "builder", questions: [oq("oq_a"), oq("oq_b")], id: "o1" },
			{ type: "outstanding-withdrawn", role: "builder", id: "o1", question: "oq_a" },
			{ type: "outstanding-questions", role: "builder", questions: [oq("oq_c")], id: "o2" },
			{ type: "outstanding-withdrawn", role: "builder", id: "o2", question: "oq_c" },
		],
	});
	expect(cancelQ(builder, "oq_a")).toBe(false);
	expect(cancelQ(builder, "oq_c")).toBe(false);
	expect(cancelQ(builder, "oq_b")).toBe("shown");
	expect(withdrawn(events).map((e) => e.question)).toEqual(["oq_b"]);
	// o1 is now fully withdrawn, o2 was closed by its restored withdrawal.
	session.resolveOutstanding("builder", "o1", true);
	session.resolveOutstanding("builder", "o2", true);
	expect(events.some((e) => e.type === "outstanding-resolved")).toBe(false);
});

test("cancel_question tells a shown withdrawal apart from a queued one", async () => {
	const t = questionTools(() => "oq1", () => "shown");
	expect(await t.cancelTool.handler({ id: "oq1" }, {})).toEqual({ content: [{ type: "text", text: CANCELLED_SHOWN_TEXT }] });
});
