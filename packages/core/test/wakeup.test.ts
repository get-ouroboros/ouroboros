// ScheduleWakeup: ClaudeBackend reports the agent's wakeups; the Session keeps them and fires them as turns.
import { describe, expect, test } from "bun:test";
import { NO_SUGGESTIONS } from "../src/loop.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import { wakeupDelay, wakeupFromInput, wakeupPrompt } from "../src/wakeup.ts";
import { type BackendKind, LOOP_SENTINEL, type Wakeup } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";
import { result, Scripted } from "./scripted-query.ts";

const usage = { input_tokens: 0, output_tokens: 0 };
const assistant = (content: Record<string, unknown>[], parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, session_id: "s", message: { id: `m${parent}${content.length}`, model: "claude-opus-5-5", usage, content } });
const call = (id: string, input: Record<string, unknown>, parent: string | null = null) => assistant([{ type: "tool_use", id, name: "ScheduleWakeup", input }], parent);
const answer = (id: string, is_error = false) => ({ type: "user", parent_tool_use_id: null, session_id: "s", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error }] } });

async function wakeupsFrom(script: Record<string, unknown>[]) {
	const got: (Wakeup | undefined)[] = [];
	const tools: { summary?: string }[] = [];
	await new Scripted({ onWakeup: (w) => got.push(w) }, [script]).send("go", (e) => e.type === "tool" && tools.push(e));
	return { got, tools };
}

test("a ScheduleWakeup result reports the wakeup with its clamped time, prompt and reason", async () => {
	const before = Date.now();
	const { got, tools } = await wakeupsFrom([call("w1", { delaySeconds: 1200, prompt: "check", reason: "tests" }), answer("w1"), result]);
	expect(got).toHaveLength(1);
	expect(got[0]).toMatchObject({ prompt: "check", reason: "tests" });
	expect(got[0]!.at).toBeGreaterThanOrEqual(before + 1_200_000);
	expect(got[0]!.at).toBeLessThan(Date.now() + 1_200_000 + 1);
	expect(tools[0]!.summary).toBe("In 20 min: tests");
});

test("the delay is clamped to 60..3600 s and defaults to 60 s", async () => {
	expect(wakeupDelay(5)).toBe(60);
	expect(wakeupDelay(99999)).toBe(3600);
	expect(wakeupDelay(undefined)).toBe(60);
	expect(wakeupDelay(Number.NaN)).toBe(60);
	const { got } = await wakeupsFrom([call("w1", { delaySeconds: 99999, prompt: "p" }), answer("w1"), result]);
	expect(got[0]!.at - Date.now()).toBeGreaterThan(3_590_000);
});

test("stop: true reports undefined, a blank prompt reports nothing, and a noop tick still schedules", async () => {
	expect((await wakeupsFrom([call("w1", { stop: true }), answer("w1"), result])).got).toEqual([undefined]);
	expect((await wakeupsFrom([call("w1", { delaySeconds: 60, prompt: "  " }), answer("w1"), result])).got).toEqual([]);
	expect((await wakeupsFrom([call("w1", { delaySeconds: 60, prompt: "p", noop: true }), answer("w1"), result])).got).toMatchObject([{ prompt: "p" }]);
});

test("an errored or a subagent's ScheduleWakeup call reports nothing", async () => {
	expect((await wakeupsFrom([call("w1", { delaySeconds: 60, prompt: "p" }), answer("w1", true), result])).got).toEqual([]);
	expect((await wakeupsFrom([call("w2", { delaySeconds: 60, prompt: "p" }, "A"), answer("w2"), result])).got).toEqual([]);
});

test("wakeupPrompt notes the reason, and maps the loop sentinel to an instruction", () => {
	const p = wakeupPrompt({ prompt: "do it", reason: "waiting on CI" });
	expect(p).toContain("<system-reminder>");
	expect(p).toContain("waiting on CI");
	expect(p).toContain("stop: true");
	expect(p.endsWith("do it")).toBe(true);
	const s = wakeupPrompt({ prompt: LOOP_SENTINEL });
	expect(s).not.toContain(LOOP_SENTINEL);
	expect(s).toContain("Continue the autonomous loop");
	expect(wakeupFromInput({ prompt: "p" }, 0)).toEqual({ at: 60_000, prompt: "p" });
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
		rounds: 2,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	return { session, builder: created[0]!, created, events };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const wakeIn = (ms: number, extra: Partial<Wakeup> = {}): Wakeup => ({ at: Date.now() + ms, prompt: "next step", reason: "polling", ...extra });
const pending = (s: Session) => s.snapshot().roles.builder?.wakeup;

test("a due wakeup runs as a turn after a wakeup user event; it shows in snapshots until then", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["woke"];
	const w = wakeIn(20);
	builder.opts!.onWakeup!(w);
	expect(pending(session)).toEqual(w);
	await tick(60);
	expect(events.find((e) => e.type === "user" && e.source === "wakeup")).toMatchObject({ role: "builder", text: "next step", reason: "polling" });
	expect(builder.prompts).toHaveLength(1);
	expect(builder.prompts[0]).toContain("polling");
	expect(builder.prompts[0]!.endsWith("next step")).toBe(true);
	expect(pending(session)).toBeUndefined();
	expect(events.some((e) => e.type === "turn-end" && e.role === "builder")).toBe(true);
});

test("a new wakeup replaces the old one; undefined clears it", async () => {
	const { session, builder } = setup();
	builder.replies = ["woke"];
	builder.opts!.onWakeup!(wakeIn(20, { prompt: "old" }));
	builder.opts!.onWakeup!(wakeIn(40, { prompt: "new" }));
	expect(pending(session)?.prompt).toBe("new");
	await tick(80);
	expect(builder.prompts).toHaveLength(1);
	expect(builder.prompts[0]!.endsWith("new")).toBe(true);
	builder.opts!.onWakeup!(wakeIn(20));
	builder.opts!.onWakeup!(undefined);
	expect(pending(session)).toBeUndefined();
	await tick(50);
	expect(builder.prompts).toHaveLength(1);
});

test("a wakeup that falls due mid-turn fires after the turn", async () => {
	const { session, builder, events } = setup();
	let finish!: () => void;
	builder.replies = [() => new Promise((r) => (finish = () => r({ text: "done", stopReason: "end_turn" }))), "woke"];
	const running = session.chat("builder", "go");
	await tick();
	builder.opts!.onWakeup!(wakeIn(10));
	await tick(40);
	expect(builder.prompts).toHaveLength(1);
	expect(pending(session)).toBeDefined();
	finish();
	await running;
	await tick(20);
	expect(builder.prompts).toHaveLength(2);
	expect(builder.prompts[1]!.endsWith("next step")).toBe(true);
	expect(events.filter((e) => e.type === "user" && e.source === "wakeup")).toHaveLength(1);
});

test("cancelWakeup, stop, reset and a backend switch clear the pending wakeup", async () => {
	const { session, builder, created } = setup();
	builder.opts!.onWakeup!(wakeIn(30_000));
	session.cancelWakeup("builder");
	expect(pending(session)).toBeUndefined();
	session.cancelWakeup("builder"); // none pending: a no-op

	builder.opts!.onWakeup!(wakeIn(30_000));
	await session.stop();
	expect(pending(session)).toBeUndefined();

	builder.opts!.onWakeup!(wakeIn(30_000));
	await session.reset("builder");
	expect(pending(session)).toBeUndefined();

	builder.opts!.onWakeup!(wakeIn(30_000));
	await session.setModel("builder", "agy:other");
	expect(pending(session)).toBeUndefined();
	// The replaced backend's late call is ignored.
	builder.opts!.onWakeup!(wakeIn(30_000));
	expect(pending(session)).toBeUndefined();
	created[2]!.opts!.onWakeup!(wakeIn(30_000));
	expect(pending(session)).toBeDefined();
	await session.close();
	expect(pending(session)).toBeUndefined();
});

const loopSetup = () => {
	const r = setup();
	return { ...r, simplifier: r.created[1]! };
};

describe("a wakeup the builder scheduled during a loop", () => {
	test("holds the review until it fires; its prompt runs as a builder turn first", async () => {
		const { session, builder, simplifier, events } = loopSetup();
		builder.replies = [
			() => {
				builder.opts!.onWakeup!(wakeIn(40, { prompt: "check CI" }));
				return Promise.resolve({ text: "waiting on CI", stopReason: "end_turn" });
			},
			"CI green",
		];
		simplifier.replies = [NO_SUGGESTIONS];
		const running = session.startLoop("do it");
		await tick(20);
		expect(simplifier.prompts).toHaveLength(0);
		expect(events.some((e) => e.type === "phase" && e.text.includes("scheduled wakeup"))).toBe(true);
		await running;
		await tick(80);
		// (a last builder turn follows the review: the loop's finish)
		expect(builder.prompts[1]!.endsWith("check CI")).toBe(true);
		expect(events.filter((e) => e.type === "user" && e.source === "wakeup")).toHaveLength(1);
		expect(simplifier.prompts).toHaveLength(1);
		expect(simplifier.prompts[0]).toContain("CI green");
		expect(pending(session)).toBeUndefined();
	});

	test("cancelWakeup while waiting lets the review start", async () => {
		const { session, builder, simplifier } = loopSetup();
		builder.replies = [
			() => {
				builder.opts!.onWakeup!(wakeIn(30_000));
				return Promise.resolve({ text: "waiting", stopReason: "end_turn" });
			},
		];
		simplifier.replies = [NO_SUGGESTIONS];
		const running = session.startLoop("do it");
		await tick(30);
		expect(simplifier.prompts).toHaveLength(0);
		session.cancelWakeup("builder");
		await running;
		await tick(20);
		expect(simplifier.prompts).toHaveLength(1);
		expect(builder.prompts.some((p) => p.includes("scheduled"))).toBe(false);
	});

	test("stop while waiting ends the loop without a review", async () => {
		const { session, builder, simplifier, events } = loopSetup();
		builder.replies = [
			() => {
				builder.opts!.onWakeup!(wakeIn(30_000));
				return Promise.resolve({ text: "waiting", stopReason: "end_turn" });
			},
		];
		const running = session.startLoop("do it");
		await tick(30);
		await session.stop();
		await running;
		expect(simplifier.prompts).toHaveLength(0);
		expect(events.find((e) => e.type === "loop-end")).toMatchObject({ stopped: "cancelled", rounds: 0 });
		expect(events.some((e) => e.type === "phase" && e.text.startsWith("review"))).toBe(false);
	});

	test("stop while waiting with no review rounds left still ends the loop cancelled", async () => {
		const { session, builder, simplifier, events } = loopSetup();
		session.setRounds(0);
		builder.replies = [
			() => {
				builder.opts!.onWakeup!(wakeIn(30_000));
				return Promise.resolve({ text: "waiting", stopReason: "end_turn" });
			},
		];
		const running = session.startLoop("do it");
		await tick(30);
		await session.stop();
		await running;
		expect(simplifier.prompts).toHaveLength(0);
		expect(events.find((e) => e.type === "loop-end")).toMatchObject({ stopped: "cancelled", rounds: 0 });
		// Cancelled, so the loop's finishing builder turn doesn't run.
		expect(builder.prompts).toHaveLength(1);
	});
});
