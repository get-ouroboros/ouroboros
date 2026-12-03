import { expect, test } from "bun:test";
import type { BackendKind, OutstandingQuestion } from "@zolbooo/ouroboros-protocol/types";
import { QUEUED_TEXT, QUESTION_TOOL, questionTools } from "../src/backends/question-tool.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";

const hookCall = (tool_use_id: string, question: string) =>
	({ hook_event_name: "PreToolUse", tool_name: QUESTION_TOOL, tool_use_id, tool_input: { question }, agent_id: "a1", agent_type: "implementer" }) as never;
const signal = { signal: new AbortController().signal };

test("submit_question queues the question with its subagent and tells the agent to carry on", async () => {
	const got: Omit<OutstandingQuestion, "role">[] = [];
	const t = questionTools((q) => void got.push(q));
	const call = (args: { question: string; context?: string; options?: string[] }, extra: unknown) =>
		t.tool.handler({ context: undefined, options: undefined, ...args }, extra);
	await t.hook(hookCall("toolu_1", "Use tabs?"), "toolu_1", signal);
	const r = await call({ question: " Use tabs? ", context: "", options: ["yes", " ", "no"] }, { _meta: { "claudecode/toolUseId": "toolu_1" } });
	expect(r).toEqual({ content: [{ type: "text", text: QUEUED_TEXT }] });
	// No tool_use id: matched by the trimmed question.
	await t.hook(hookCall("toolu_2", " Which db? "), "toolu_2", signal);
	await call({ question: "Which db?" }, {});
	// No hook note: the session's own agent.
	await call({ question: "Mine?" }, {});
	expect(got).toEqual([
		{ question: "Use tabs?", options: ["yes", "no"], subagent: "implementer" },
		{ question: "Which db?", subagent: "implementer" },
		{ question: "Mine?" },
	]);
	expect((await call({ question: "  " }, {})).isError).toBe(true);
	expect(got.length).toBe(3);
});

function setup() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events };
}

const ask = (b: FakeBackend, question: string, subagent?: string) =>
	b.opts!.onOutstandingQuestion!({ question, role: b.role, ...(subagent && { subagent }) });

test("questions asked in a plain turn are emitted when the turn ends, then cleared", async () => {
	const { session, builder, events } = setup();
	builder.replies = [async () => {
		ask(builder, "Which db?");
		expect(events.some((e) => e.type === "outstanding-questions")).toBe(false);
		return { text: "ok", stopReason: "end_turn" };
	}, "again"];
	await session.chat("builder", "go");
	const out = events.filter((e) => e.type === "outstanding-questions");
	expect(out).toEqual([{ type: "outstanding-questions", role: "builder", questions: [{ question: "Which db?", role: "builder" }] }]);
	expect(session.history()).toContainEqual(out[0]!);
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
		{ type: "outstanding-questions", role: "builder", questions: [{ question: "Q1", role: "builder" }] },
		{ type: "outstanding-questions", role: "simplifier", questions: [{ question: "Q2", role: "simplifier", subagent: "Explore" }] },
	]);
});
