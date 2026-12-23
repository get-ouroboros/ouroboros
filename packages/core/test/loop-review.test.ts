// /loop-review: the whole loop, delivery included, run up to n times with the same task.
import { expect, test } from "bun:test";
import { NO_SUGGESTIONS } from "../src/loop.ts";
import { FINISH_PROMPTS, Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend, noTs } from "./fake-backend.ts";

/** A fake that can rewind, so loop messages are editable; a checkpoint is how many prompts there were. */
class RewindBackend extends FakeBackend {
	checkpoint() {
		return String(this.prompts.length);
	}
	async rewind(cp: string) {
		this.prompts.splice(Number(cp));
	}
}

function setup(o: Partial<SessionOptions> = {}) {
	const created: RewindBackend[] = [];
	const session = new Session({
		create: (kind, c) => {
			const b = new RewindBackend(kind, c.role, c.model, c.effort, [], c);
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
		...o,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [RewindBackend, RewindBackend];
	return { session, builder, simplifier, events };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const loopEnds = (events: SessionEvent[]) => events.filter((e) => e.type === "loop-end");
const phases = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "phase" ? [e.text] : []));
const userEvents = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "user" && e.source === "chat" ? [e] : []));
const deliveries = (b: FakeBackend) => b.prompts.filter((p) => p === FINISH_PROMPTS.multi).length;
const cost = (text: string, costUsd: number) => ({ text, stopReason: "end_turn", costUsd });

test("each pass builds, reviews and delivers; one user event and one loop-end", async () => {
	const { session, builder, simplifier, events } = setup({ rounds: 1 });
	builder.replies = [cost("built 1", 1), "applied 1", "committed 1", cost("built 2", 2), "applied 2", "committed 2", "built 3", "applied 3", "committed 3"];
	simplifier.replies = ["1. a", "2. b", "3. c"];
	const images = [{ mimeType: "image/png", data: "aGk=" }];
	await session.startLoop("/fix add a parser", images, undefined, 3);

	expect(builder.prompts).toHaveLength(9);
	expect(builder.prompts[0]).toBe("/fix add a parser");
	for (const [i, pass] of [[3, 2], [6, 3]] as const) {
		expect(builder.prompts[i]).toStartWith(`/fix add a parser\n\n(This is pass ${pass} of 3 of the same task.`);
		expect(builder.prompts[i]).toContain("change nothing and say so");
	}
	// Each pass's build sends the images: its conversation is a fresh one.
	expect(builder.sentImages.map((x) => !!x)).toEqual([true, false, false, true, false, false, true, false, false]);
	// Before passes 2 and 3 only.
	expect([builder.resets, simplifier.resets]).toEqual([2, 2]);
	expect(events.flatMap((e) => (e.type === "info" ? [`${e.role}: ${e.text}`] : []))).toEqual([
		"builder: Pass 2 of 3 starts with a fresh context.",
		"simplifier: Pass 2 of 3 starts with a fresh context.",
		"builder: Pass 3 of 3 starts with a fresh context.",
		"simplifier: Pass 3 of 3 starts with a fresh context.",
	]);
	// The page keeps everything.
	expect(events.some((e) => e.type === "cleared")).toBe(false);
	expect(userEvents(session.history())).toHaveLength(1);
	expect(session.history().filter((e) => e.type === "turn-start")).toHaveLength(12);
	// The builder is told what the previous pass delivered; the reviewer is not.
	expect(builder.prompts[0]).not.toContain("previous_delivery_report");
	expect(builder.prompts[3]).toContain("<previous_delivery_report>\ncommitted 1\n</previous_delivery_report>");
	expect(builder.prompts[6]).toContain("<previous_delivery_report>\ncommitted 2\n</previous_delivery_report>");
	for (const p of simplifier.prompts) expect(p).not.toContain("previous_delivery_report");
	expect(deliveries(builder)).toBe(3);
	for (const p of simplifier.prompts) {
		expect(p).toContain("<task>\n/fix add a parser\n</task>");
		expect(p).not.toContain("This is pass");
	}
	expect(userEvents(events)).toHaveLength(1);
	expect(userEvents(events)[0]).toMatchObject({ text: "/fix add a parser", loop: true, passes: 3 });
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 3, stopped: "max-rounds", costUsd: 3, passes: 3 }]);
	expect(phases(events).filter((p) => p.startsWith("pass "))).toEqual(["pass 1/3", "pass 2/3", "pass 3/3"]);
	expect(events.find((e) => e.type === "phase" && e.text === "pass 1/3")).not.toHaveProperty("role");
	expect(events.some((e) => e.type === "state" && !e.state.loop && e.state.busy)).toBe(false);
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false });
	expect(session.snapshot().lastTask).toBe("/fix add a parser");
});

test("a pass whose first review finds nothing is delivered and ends the series", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["built 1", "applied", "committed 1", "built 2", "committed 2"];
	simplifier.replies = ["1. a", NO_SUGGESTIONS, NO_SUGGESTIONS];
	await session.startLoop("task", undefined, undefined, 5);
	// Pass 1's clean round 2 came after suggestions, so it did not end the series.
	expect(builder.prompts).toHaveLength(5);
	expect(deliveries(builder)).toBe(2);
	expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 3, stopped: "no-suggestions", passes: 2 }]);
	expect(phases(events)).toContain("done: pass 2 of 5 had no suggestions in its first review");
});

test("without review rounds there is no early stop", async () => {
	const { session, builder, simplifier, events } = setup({ rounds: 0 });
	await session.startLoop("task", undefined, undefined, 3);
	expect(builder.prompts).toHaveLength(6);
	// The simplifier never ran, so it keeps its conversation.
	expect([builder.resets, simplifier.resets]).toEqual([2, 0]);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 0, stopped: "max-rounds", passes: 3 }]);
});

test("a review the user handed over is not a clean one", async () => {
	const { session, builder, simplifier, events } = setup();
	simplifier.replies = ["hang", NO_SUGGESTIONS];
	const running = session.startLoop("task", undefined, undefined, 3);
	await tick();
	await session.handOver();
	await running;
	expect(deliveries(builder)).toBe(2);
	expect(loopEnds(events)).toMatchObject([{ passes: 2, rounds: 2 }]);
});

test("a stop in pass 2 is continued, and the remaining passes follow with the same early stop", async () => {
	const { session, builder, simplifier, events } = setup({ rounds: 1 });
	builder.replies = ["built 1", "applied", "committed 1", "hang"];
	simplifier.replies = ["1. a"];
	const running = session.startLoop("task", [{ mimeType: "image/png", data: "aGk=" }], undefined, 4);
	await tick();
	await session.stop();
	await running;
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 1, stopped: "cancelled", passes: 2 }]);
	expect(session.snapshot().canContinueLoop).toBe(true);

	events.length = 0;
	builder.prompts.length = 0;
	builder.sentImages.length = 0;
	builder.replies = ["built 2", "applied", "committed 2", "built 3", "committed 3"];
	simplifier.replies = ["2. b", NO_SUGGESTIONS];
	await session.continueLoop();
	expect(builder.prompts[0]).toStartWith("Your previous turn on this step was interrupted");
	expect(builder.prompts[0]).toContain("task\n\n(This is pass 2 of 4");
	expect(builder.prompts[3]).toStartWith("task\n\n(This is pass 3 of 4");
	expect(builder.prompts[0]).toContain("<previous_delivery_report>\ncommitted 1\n");
	// The stopped build's conversation has the images; pass 3's is a fresh one.
	expect(builder.sentImages.map((x) => !!x)).toEqual([false, false, false, true, false]);
	expect(deliveries(builder)).toBe(2);
	expect(phases(events)).toContain("done: pass 3 of 4 had no suggestions in its first review");
	// Totals of what ran since the continue.
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 2, stopped: "no-suggestions", passes: 2 }]);
	expect(session.snapshot().canContinueLoop).toBe(false);
});

test("a stop that lands after a delivery finished leaves the next pass's build to continue", async () => {
	const { session, builder, events } = setup({ rounds: 0 });
	builder.replies = [
		"built 1",
		async () => {
			// The turn still ends normally.
			void session.stop();
			return { text: "committed 1", stopReason: "end_turn" };
		},
	];
	// The scripted turn's own interrupt would win the race, so make it a no-op for this stop.
	builder.interrupt = async () => {};
	await session.startLoop("task", [{ mimeType: "image/png", data: "aGk=" }], undefined, 2);
	expect(builder.prompts).toHaveLength(2);
	expect(loopEnds(events)).toMatchObject([{ stopped: "cancelled", passes: 2 }]);
	expect(builder.resets).toBe(1);
	await session.continueLoop();
	expect(builder.prompts[2]).toContain("(This is pass 2 of 2");
	expect(builder.prompts[2]).toContain("<previous_delivery_report>\ncommitted 1\n");
	// Pass 2's build never went out, so it sends the images now.
	expect(builder.sentImages.map((x) => !!x)).toEqual([true, false, true, false]);
	expect(deliveries(builder)).toBe(2);
});

test("a stopped or failed delivery ends the series", async () => {
	for (const stopReason of ["cancelled", "error", "max_turns"]) {
		const { session, builder, events } = setup({ rounds: 0 });
		builder.replies = ["built", { text: "", stopReason }];
		await session.startLoop("task", undefined, undefined, 3);
		expect(builder.prompts).toHaveLength(2);
		expect(loopEnds(events)).toMatchObject([{ stopped: "max-rounds", passes: 1 }]);
		expect(session.snapshot()).toMatchObject({ busy: false, canContinueLoop: false });
		expect(!!session.snapshot().roles.builder!.canContinue).toBe(stopReason !== "max_turns");
	}
});

test("a simplifier that did not review in a pass keeps its conversation", async () => {
	const { session, builder, simplifier } = setup({ rounds: 1 });
	simplifier.replies = ["1. a", "2. b"];
	session.subscribe((e) => {
		if (e.type === "phase" && e.text === "pass 2/3") session.setRounds(0);
		if (e.type === "phase" && e.text === "pass 3/3") session.setRounds(1);
	});
	await session.startLoop("task", undefined, undefined, 3);
	expect([builder.resets, simplifier.resets]).toEqual([2, 1]);
	expect(simplifier.prompts).toHaveLength(2);
	expect(simplifier.prompts[1]).toStartWith("You are reviewing work");
});

test("an early review counts as one, though rounds drop to 0 before it is used", async () => {
	for (const stopped of [false, true]) {
		const { session, builder, simplifier } = setup({ rounds: 1 });
		const gate = Promise.withResolvers<void>();
		builder.replies = [
			stopped
				? "hang"
				: async () => {
						await gate.promise;
						return { text: "built 1", stopReason: "end_turn" };
					},
		];
		simplifier.replies = ["1. a"];
		const running = session.startLoop("task", undefined, undefined, 2);
		await tick();
		await session.startReview();
		await tick();
		expect(simplifier.prompts).toHaveLength(1);
		session.setRounds(0);
		if (stopped) await session.stop();
		gate.resolve();
		await running;
		if (stopped) await session.continueLoop();
		expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	}
});

test("a delivery without a reply leaves no report, rather than an earlier reply", async () => {
	const { session, builder } = setup({ rounds: 0 });
	builder.replies = ["built 1", { text: " ", stopReason: "end_turn" }];
	await session.startLoop("task", undefined, undefined, 2);
	expect(builder.prompts[2]).toContain("(This is pass 2 of 2");
	expect(builder.prompts[2]).not.toContain("previous_delivery_report");
});

test("queued messages survive the fresh context", async () => {
	const { session, builder } = setup({ rounds: 0 });
	builder.canSteer = false;
	const gate = Promise.withResolvers<void>();
	builder.replies = [
		"built 1",
		async () => {
			await gate.promise;
			return { text: "committed 1", stopReason: "end_turn" };
		},
	];
	const running = session.startLoop("task", undefined, undefined, 2);
	await tick();
	await session.steer("builder", "mind the docs");
	await session.after("builder", "then this");
	gate.resolve();
	await running;
	await tick();
	expect(builder.resets).toBe(1);
	expect(builder.prompts[2]).toContain("mind the docs");
	expect(builder.prompts.at(-1)).toBe("then this");
});

test("a failing reset ends the loop once, with an error", async () => {
	const { session, builder, events } = setup({ rounds: 0 });
	builder.reset = async () => {
		throw new Error("no fresh conversation");
	};
	await session.startLoop("task", undefined, undefined, 3);
	expect(builder.prompts).toHaveLength(2);
	expect(events.filter((e) => e.type === "error")).toMatchObject([{ message: "no fresh conversation" }]);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 0, stopped: "error", passes: 1 }]);
	expect(session.snapshot().busy).toBe(false);
});

test("/after messages wait for the last pass, and /review works again in each pass", async () => {
	const { session, builder, simplifier } = setup({ rounds: 1 });
	const gate = Promise.withResolvers<void>();
	builder.replies = [
		"built 1",
		"applied 1",
		"committed 1",
		async () => {
			await gate.promise;
			return { text: "built 2", stopReason: "end_turn" };
		},
		"applied 2",
		"committed 2",
	];
	simplifier.replies = ["1. a", "2. b"];
	const running = session.startLoop("task", undefined, undefined, 2);
	await session.after("builder", "then this");
	await tick();
	await session.startReview("mind the parser");
	gate.resolve();
	await running;
	await tick();
	expect(builder.prompts).toHaveLength(7);
	expect(builder.prompts[6]).toBe("then this");
	expect(simplifier.prompts.at(-1)).toContain("mind the parser");
});

test("editing the message of a repeated loop reruns it with the same passes", async () => {
	const { session, builder, events } = setup({ rounds: 0 });
	await session.startLoop("task", undefined, undefined, 2);
	const mid = userEvents(events)[0]!.mid!;
	events.length = 0;
	await session.edit("builder", mid, "new task");
	expect(builder.prompts).toHaveLength(4);
	expect(builder.prompts[0]).toBe("new task");
	expect(userEvents(events)[0]).toMatchObject({ text: "new task", loop: true, passes: 2 });
	expect(loopEnds(events)).toMatchObject([{ passes: 2 }]);
});

test("an error thrown in a later pass ends the loop once, with the totals so far", async () => {
	const { session, events } = setup({ rounds: 0 });
	let turns = 0;
	session.subscribe((e) => {
		if (e.type === "turn-start" && ++turns === 3) throw new Error("boom");
	});
	await session.startLoop("task", undefined, undefined, 3);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 0, stopped: "error", passes: 2 }]);
	expect(session.snapshot().busy).toBe(false);
});

test("bad passes, research mode, no loop feature and no task are refused", async () => {
	const { session, builder, events } = setup();
	for (const passes of [0, 21, 1.5, "3" as unknown as number, null as unknown as number]) {
		await expect(session.startLoop("task", undefined, undefined, passes)).rejects.toThrow("Passes must be a whole number from 1 to 20.");
	}
	await expect(session.startLoop("  ", undefined, undefined, 2)).rejects.toThrow(/needs a task/);
	await expect(session.startLoop(undefined, [], undefined, 2)).rejects.toThrow(/needs a task/);
	await session.setResearch(true);
	await expect(session.startLoop("task", undefined, undefined, 2)).rejects.toThrow(/Research mode/);

	const off = setup({ features: { loop: false } });
	await expect(off.session.startLoop("task", undefined, undefined, 2)).rejects.toThrow(/loop is turned off/);

	for (const x of [builder, off.builder]) expect(x.prompts).toEqual([]);
	expect(userEvents(events)).toEqual([]);
});

test("a reset or /tag as the prompt is refused, and the conversation stays", async () => {
	const { session, builder, events } = setup();
	await session.chat("builder", "hello");
	const before = session.history();
	const prompts = [...builder.prompts];
	for (const task of ["/clear", " /clear-all ", "/ca", "/tag", "/tag push v1", "/tag a b"]) {
		await expect(session.startLoop(task, undefined, undefined, 2)).rejects.toThrow(/can't be repeated/);
	}
	expect(session.history()).toEqual(before);
	expect(builder.prompts).toEqual(prompts);
	expect(events.some((e) => e.type === "cleared")).toBe(false);
	// Only the commands themselves: a task that merely starts like one runs.
	await session.startLoop("/clearance page is broken", undefined, undefined, 1);
	expect(loopEnds(events)).toHaveLength(1);
});

test("an ordinary loop's events carry no passes and no pass phase", async () => {
	const { session, builder, simplifier, events } = setup({ rounds: 0 });
	await session.startLoop("task");
	expect([builder.resets, simplifier.resets]).toEqual([0, 0]);
	expect(userEvents(events)[0]).not.toHaveProperty("passes");
	expect(loopEnds(events)[0]).not.toHaveProperty("passes");
	expect(phases(events)).toEqual(["build", "done: ran 0 rounds", "Committing"]);
});
