// /loop-review: review rounds on existing work and delivery, run up to n times with the same instructions.
import { expect, test } from "bun:test";
import { NO_SUGGESTIONS } from "../src/loop.ts";
import { deliveries, loopEnds, phases, setup, tick, userEvents } from "./passes-setup.ts";

const NOTE = "of reviewing the same work";
const instructions = "<user_instructions>\nmind the parser\n</user_instructions>";

test("each pass reviews with the prompt and delivers; the builder is never given it", async () => {
	const { session, builder, simplifier, events } = setup({ rounds: 1 });
	builder.replies = ["applied 1", "committed 1", "applied 2", "committed 2", "applied 3", "committed 3"];
	simplifier.replies = ["1. a", "2. b", "3. c"];
	await session.startReview("mind the parser", 3);

	// An apply and a delivery per pass: no build.
	expect(builder.prompts).toHaveLength(6);
	for (const p of builder.prompts) expect(p).not.toContain("mind the parser");
	expect(deliveries(builder)).toBe(3);
	expect(simplifier.prompts).toHaveLength(3);
	for (const p of simplifier.prompts) expect(p).toContain(instructions);
	// Only the reviewer starts afresh: the builder keeps what it did.
	expect([builder.resets, simplifier.resets]).toEqual([0, 2]);
	expect(events.flatMap((e) => (e.type === "info" ? [`${e.role}: ${e.text}`] : []))).toEqual(["simplifier: Pass 2 of 3 starts with a fresh context.", "simplifier: Pass 3 of 3 starts with a fresh context."]);
	expect(simplifier.prompts[0]).not.toContain(NOTE);
	expect(simplifier.prompts[1]).toContain("(This is pass 2 of 3 of reviewing the same work.");
	expect(simplifier.prompts[1]).toContain("<builder_message>\ncommitted 1\n</builder_message>");
	expect(simplifier.prompts[2]).toContain("(This is pass 3 of 3");
	expect(simplifier.prompts[2]).toContain("<builder_message>\ncommitted 2\n</builder_message>");
	expect(events.filter((e) => e.type === "user")).toEqual([{ type: "user", role: "simplifier", text: "mind the parser", source: "review" }]);
	expect(userEvents(events)).toEqual([]);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 3, stopped: "max-rounds", passes: 3 }]);
	expect(phases(events).filter((p) => p.startsWith("pass "))).toEqual(["pass 1/3", "pass 2/3", "pass 3/3"]);
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false });
});

test("a pass whose first review finds nothing is delivered and ends the series, also without a prompt", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["applied", "committed 1", "committed 2"];
	simplifier.replies = ["1. a", NO_SUGGESTIONS, NO_SUGGESTIONS];
	await session.startReview("", 5);
	expect(builder.prompts).toHaveLength(3);
	expect(deliveries(builder)).toBe(2);
	for (const p of simplifier.prompts) expect(p).not.toContain("<user_instructions>");
	expect(events.filter((e) => e.type === "user")).toEqual([]);
	expect(loopEnds(events)).toEqual([{ type: "loop-end", rounds: 3, stopped: "no-suggestions", passes: 2 }]);
	expect(phases(events)).toContain("done: pass 2 of 5 had no suggestions in its first review");
});

for (const step of ["review", "apply"]) {
	test(`a stop in pass 2's ${step} is continued, and the remaining passes run without a build`, async () => {
		const { session, builder, simplifier, events } = setup({ rounds: 1 });
		builder.replies = ["applied 1", "committed 1", ...(step === "apply" ? ["hang"] : [])];
		simplifier.replies = ["1. a", step === "apply" ? "2. b" : "hang"];
		const running = session.startReview("mind the parser", 3);
		await tick();
		await session.stop();
		await running;
		expect(loopEnds(events)).toMatchObject([{ stopped: "cancelled", passes: 2 }]);
		expect(session.snapshot().canContinueLoop).toBe(true);

		events.length = 0;
		builder.prompts.length = 0;
		simplifier.prompts.length = 0;
		builder.replies = ["applied 2", "committed 2", "applied 3", "committed 3"];
		simplifier.replies = step === "apply" ? ["3. c"] : ["2. b", "3. c"];
		await session.continueLoop();
		expect(builder.prompts).toHaveLength(4);
		expect((step === "apply" ? builder : simplifier).prompts[0]).toStartWith("Your previous turn on this step was interrupted");
		expect(deliveries(builder)).toBe(2);
		if (step === "review") expect(simplifier.prompts[0]).toContain("(This is pass 2 of 3");
		expect(simplifier.prompts.at(-1)).toContain("(This is pass 3 of 3");
		for (const p of simplifier.prompts) expect(p).toContain(instructions);
		expect(builder.resets).toBe(0);
		expect(loopEnds(events)).toMatchObject([{ stopped: "max-rounds", passes: 2 }]);
		expect(session.snapshot().canContinueLoop).toBe(false);
	});
}

test("bad passes, a busy session, rounds 0, research mode and no loop feature are refused", async () => {
	const refused = async (s: ReturnType<typeof setup>, error: RegExp, passes = 2) => {
		const before = s.events.length;
		const prompts = [s.builder.prompts.length, s.simplifier.prompts.length];
		await expect(s.session.startReview("focus", passes)).rejects.toThrow(error);
		expect(s.events.slice(before)).toEqual([]);
		expect([s.builder.prompts.length, s.simplifier.prompts.length]).toEqual(prompts);
	};

	const s = setup();
	for (const passes of [0, 21, 1.5, "3" as unknown as number, null as unknown as number]) await refused(s, /Passes must be a whole number from 1 to 20/, passes);

	// Unlike /review, it neither starts beside a chat turn nor adds to a running loop.
	for (const loop of [false, true]) {
		const busy = setup();
		busy.builder.replies = ["hang"];
		const running = loop ? busy.session.startLoop("task") : busy.session.chat("builder", "hello");
		await tick();
		await refused(busy, /Wait for the running turn/);
		await busy.session.stop();
		await running;
	}

	await refused(setup({ rounds: 0 }), /Review rounds is set to 0/);
	await refused(setup({ features: { loop: false } }), /loop is turned off/);
	await s.session.setResearch(true);
	await refused(s, /Research mode/);
});
