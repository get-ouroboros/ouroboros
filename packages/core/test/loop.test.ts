import { describe, expect, test } from "bun:test";
import { isNoSuggestions, NO_SUGGESTIONS, reviewPrompt, runLoop } from "../src/loop.ts";
import { DESIGN_CHECK } from "../src/review-criteria.ts";
import type { AgentEvent, Role } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

function setup() {
	const log: string[] = [];
	const builder = new FakeBackend("claude", "builder", "m", "low", log);
	const simplifier = new FakeBackend("agy", "simplifier", "m", undefined, log);
	const phases: string[] = [];
	const events: [Role, AgentEvent][] = [];
	const base = {
		builder,
		simplifier,
		onPhase: (p: string) => phases.push(p),
		onEvent: (r: Role, e: AgentEvent) => events.push([r, e]),
	};
	return { log, builder, simplifier, phases, events, base };
}

describe("runLoop", () => {
	test("builds, reviews, applies suggestions verbatim, and repeats", async () => {
		const { log, builder, simplifier, phases, events, base } = setup();
		const suggestions = "1. src/a.ts: inline helper `foo`, it has one caller.\n2. src/b.ts: drop unused option.";
		builder.replies = [{ text: "Built it.", stopReason: "end_turn", costUsd: 0.5 }, "Applied 1 and 2.", "Applied 3."];
		simplifier.replies = [suggestions, "3. src/c.ts: remove dead branch."];

		const summary = await runLoop({ ...base, task: "Add a CLI flag", rounds: 2 });

		expect(log).toEqual(["builder", "simplifier", "builder", "simplifier", "builder"]);
		expect(builder.prompts[0]).toBe("Add a CLI flag");
		expect(simplifier.prompts[0]).toContain("Add a CLI flag");
		expect(simplifier.prompts[0]).toContain("Built it.");
		expect(simplifier.prompts[0]).toContain(NO_SUGGESTIONS);
		expect(simplifier.prompts[0]).toMatch(/create or edit any files/i);
		expect(simplifier.prompts[0]).toMatch(/do not save it to a file/i);
		expect(simplifier.prompts[0]).toMatch(/correctness[\s\S]*simplifications/);
		expect(simplifier.prompts[0]).toMatch(/"Correctness"[\s\S]*"Simplifications"/);
		expect(builder.prompts[1]).toContain(suggestions);
		expect(builder.prompts[1]).toMatch(/cannot edit files/);
		expect(builder.prompts[1]).toMatch(/fix the ones you confirm are real/);
		expect(simplifier.prompts[1]).toMatch(/applied \(or declined/);
		expect(simplifier.prompts[1]).toContain("Applied 1 and 2.");
		expect(simplifier.prompts[1]).toMatch(/re-check the correctness/);
		expect(builder.prompts[2]).toContain("3. src/c.ts: remove dead branch.");
		expect(phases).toEqual(["build", "review 1/2", "apply 1/2", "review 2/2", "apply 2/2", "done: ran 2 rounds"]);
		expect(summary).toEqual({ rounds: 2, stopped: "max-rounds", costUsd: 0.5 });
		expect(events[0]).toEqual(["builder", { type: "text", text: "Built it." }]);
	});

	test("stops when the simplifier has no suggestions", async () => {
		const { log, simplifier, phases, base } = setup();
		simplifier.replies = ["I checked the diff; it is already minimal.\n\n**NO_SUGGESTIONS**"];
		const summary = await runLoop({ ...base, task: "t", rounds: 3 });
		expect(log).toEqual(["builder", "simplifier"]);
		expect(summary.stopped).toBe("no-suggestions");
		expect(summary.rounds).toBe(1);
		expect(summary.costUsd).toBeUndefined();
		expect(phases.at(-1)).toBe("done: simplifier had no suggestions");
	});

	test("a failed review stops the loop instead of reaching the builder as findings", async () => {
		const { log, phases, simplifier, base } = setup();
		simplifier.replies = [{ text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n", stopReason: "error" }];
		const summary = await runLoop({ ...base, task: "t", rounds: 3 });
		expect(log).toEqual(["builder", "simplifier"]);
		expect(summary).toMatchObject({ rounds: 1, stopped: "error" });
		expect(phases.at(-1)).toBe("stopped: simplifier turn failed");
	});

	test("picks up a rounds change while running", async () => {
		const { phases, builder, simplifier, base } = setup();
		builder.replies = ["Built.", "Applied 1.", "Applied 2."];
		simplifier.replies = ["1. a", "2. b"];
		let rounds = 1;
		const summary = await runLoop({ ...base, task: "t", rounds: () => rounds, onPhase: (p) => { phases.push(p); if (p === "build") rounds = 2; } });
		expect(phases).toEqual(["build", "review 1/2", "apply 1/2", "review 2/2", "apply 2/2", "done: ran 2 rounds"]);
		expect(summary).toMatchObject({ rounds: 2, stopped: "max-rounds" });
	});

	test("respects the rounds limit", async () => {
		const { log, simplifier, base } = setup();
		simplifier.replies = ["1. x", "1. y", "1. z"];
		const summary = await runLoop({ ...base, task: "t", rounds: 1 });
		expect(log).toEqual(["builder", "simplifier", "builder"]);
		expect(summary).toMatchObject({ rounds: 1, stopped: "max-rounds" });
	});

	test("a cancelled turn stops the loop", async () => {
		const { log, builder, simplifier, base } = setup();
		simplifier.replies = ["1. x"];
		builder.replies = ["built", { text: "", stopReason: "cancelled" }];
		const summary = await runLoop({ ...base, task: "t", rounds: 3 });
		expect(log).toEqual(["builder", "simplifier", "builder"]);
		expect(summary.stopped).toBe("cancelled");
	});

	test("aborting the signal interrupts the running backend", async () => {
		const { log, simplifier, base } = setup();
		simplifier.replies = ["hang"];
		const ctl = new AbortController();
		const p = runLoop({ ...base, task: "t", rounds: 3, signal: ctl.signal });
		await Bun.sleep(5);
		ctl.abort();
		expect(await p).toMatchObject({ rounds: 1, stopped: "cancelled" });
		expect(log).toEqual(["builder", "simplifier"]);
	});

	test("skipBuild reviews existing work first", async () => {
		const { log, builder, simplifier, phases, base } = setup();
		simplifier.replies = ["1. x", NO_SUGGESTIONS];
		const summary = await runLoop({ ...base, skipBuild: true, builderMessage: "I wrote parser.ts", rounds: 2 });
		expect(log).toEqual(["simplifier", "builder", "simplifier"]);
		expect(phases[0]).toBe("review 1/2");
		expect(simplifier.prompts[0]).toContain("I wrote parser.ts");
		expect(simplifier.prompts[0]).toMatch(/isn't restated/);
		expect(builder.prompts[0]).toContain("1. x");
		expect(summary).toMatchObject({ rounds: 2, stopped: "no-suggestions" });
	});

	test("the user's review instructions are in every review prompt", async () => {
		const { builder, simplifier, base } = setup();
		builder.replies = ["Applied.", "Applied again."];
		simplifier.replies = ["1. fix a", "2. fix b"];
		await runLoop({ ...base, skipBuild: true, reviewFocus: "  focus on the auth module \n", rounds: 2 });
		for (const p of simplifier.prompts) expect(p).toContain("<user_instructions>\nfocus on the auth module\n</user_instructions>");
		expect(simplifier.prompts[1]).toMatch(/fresh, full review/);
	});

	test("no instructions section without review instructions", () => {
		expect(reviewPrompt(1, "t", "m")).not.toContain("user_instructions");
		expect(reviewPrompt(2, "t", "m", "  ")).not.toContain("user_instructions");
	});

	test("a task is required unless skipBuild is set", async () => {
		const { base } = setup();
		await expect(runLoop({ ...base, rounds: 1 })).rejects.toThrow(/task is required/);
	});
});

const queue = (...prompts: string[]) => {
	const q = [...prompts];
	return async () => q.shift();
};

describe("runLoop with builder follow-up turns", () => {
	test("a follow-up turn after the build runs before the review, which sees its text", async () => {
		const { log, builder, simplifier, base } = setup();
		builder.replies = ["Started.", "CI is green."];
		simplifier.replies = [NO_SUGGESTIONS];
		const summary = await runLoop({ ...base, task: "t", rounds: 1, nextBuilderTurn: queue("check CI") });
		expect(log).toEqual(["builder", "builder", "simplifier"]);
		expect(builder.prompts[1]).toBe("check CI");
		expect(simplifier.prompts[0]).toContain("CI is green.");
		expect(simplifier.prompts[0]).not.toContain("Started.");
		expect(summary.stopped).toBe("no-suggestions");
	});

	test("a follow-up turn after an apply turn runs before the next round", async () => {
		const { log, builder, simplifier, base } = setup();
		builder.replies = ["Built.", "Applied.", "Applied and CI green."];
		simplifier.replies = ["1. fix a", NO_SUGGESTIONS];
		let asked = 0;
		const next = async () => (++asked === 2 ? "check CI" : undefined);
		await runLoop({ ...base, task: "t", rounds: 2, nextBuilderTurn: next });
		expect(log).toEqual(["builder", "simplifier", "builder", "builder", "simplifier"]);
		expect(simplifier.prompts[1]).toContain("Applied and CI green.");
	});

	test("a follow-up turn without text keeps the builder's earlier message for the review", async () => {
		const { builder, simplifier, base } = setup();
		builder.replies = ["Started, waiting on CI.", "  "];
		simplifier.replies = [NO_SUGGESTIONS];
		await runLoop({ ...base, task: "t", rounds: 1, nextBuilderTurn: queue("check CI") });
		expect(simplifier.prompts[0]).toContain("Started, waiting on CI.");
	});

	test("stopped while waiting for a follow-up: cancelled at the builder's step, no review", async () => {
		const { builder, simplifier, base } = setup();
		builder.replies = ["Started."];
		const ctl = new AbortController();
		const next = async () => {
			ctl.abort();
			return undefined;
		};
		const phases: string[] = [];
		const summary = await runLoop({ ...base, task: "t", rounds: 0, signal: ctl.signal, nextBuilderTurn: next, onPhase: (p) => phases.push(p) });
		expect(summary).toMatchObject({ stopped: "cancelled", rounds: 0, resume: { step: { phase: "build" } } });
		expect(simplifier.prompts).toHaveLength(0);
		expect(phases.some((p) => p.startsWith("review"))).toBe(false);
	});

	test("a cancelled follow-up turn stops the loop at its step", async () => {
		const { builder, simplifier, base } = setup();
		builder.replies = ["Started.", { text: "half", stopReason: "cancelled" }];
		const summary = await runLoop({ ...base, task: "t", rounds: 1, nextBuilderTurn: queue("check CI") });
		expect(summary).toMatchObject({ stopped: "cancelled", rounds: 0, resume: { step: { phase: "build" } } });
		expect(simplifier.prompts).toHaveLength(0);
	});

	test("a failed follow-up turn after an apply resumes at the apply step", async () => {
		const { builder, base } = setup();
		builder.replies = ["Built.", "Applied.", { text: "", stopReason: "cancelled" }];
		const s = base.simplifier as FakeBackend;
		s.replies = ["1. fix a"];
		let asked = 0;
		const summary = await runLoop({ ...base, task: "t", rounds: 2, nextBuilderTurn: async () => (++asked === 2 ? "check CI" : undefined) });
		expect(summary).toMatchObject({ stopped: "cancelled", rounds: 1, resume: { step: { phase: "apply", round: 1, suggestions: "1. fix a" } } });
	});
});

test("isNoSuggestions is tolerant but not fooled by long replies", () => {
	expect(isNoSuggestions("NO_SUGGESTIONS")).toBe(true);
	expect(isNoSuggestions("  `NO_SUGGESTIONS`\n")).toBe(true);
	expect(isNoSuggestions("Looks good. NO_SUGGESTIONS")).toBe(true);
	expect(isNoSuggestions(`1. ${"a".repeat(400)}\nOtherwise NO_SUGGESTIONS`)).toBe(false);
	expect(isNoSuggestions("1. Remove foo")).toBe(false);
});

test("every review round asks about layer boundaries and illegal states", () => {
	for (const round of [1, 2]) expect(reviewPrompt(round, "task", "done")).toContain(DESIGN_CHECK);
});

describe("runLoop after the reviewer was cleared", () => {
	test("a cleared reviewer gets the first round's full prompt with the task again", async () => {
		const { simplifier, builder, base } = setup();
		builder.replies = ["Built it.", "Applied."];
		simplifier.replies = ["1. src/a.ts: inline foo.", NO_SUGGESTIONS];
		const cleared = [false, true];
		await runLoop({ ...base, task: "Add a CLI flag", rounds: 2, reviewerCleared: () => cleared.shift() ?? false });
		expect(simplifier.prompts[1]).toContain("Add a CLI flag");
		expect(simplifier.prompts[1]).toBe(simplifier.prompts[0]!.replace("Built it.", "Applied."));
	});

	test("an async onTurnStart is awaited before the turn is sent", async () => {
		const { log, base } = setup();
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const run = runLoop({ ...base, task: "t", rounds: 1, onTurnStart: (role) => (role === "builder" ? gate : undefined) });
		await new Promise((r) => setTimeout(r, 10));
		expect(log).toEqual([]);
		release();
		await run;
		expect(log[0]).toBe("builder");
	});

	test("stopped while onTurnStart waits: the turn ends without sending", async () => {
		const { log, base } = setup();
		const ctl = new AbortController();
		const ended: string[] = [];
		const summary = await runLoop({
			...base,
			task: "t",
			rounds: 1,
			signal: ctl.signal,
			onTurnStart: async () => ctl.abort(),
			onTurnEnd: (role) => void ended.push(role),
		});
		expect(log).toEqual([]);
		expect(ended).toEqual(["builder"]);
		expect(summary.stopped).toBe("cancelled");
	});

	test("an early review still waiting in onTurnStart when its builder step fails is never sent", async () => {
		const { log, builder, base } = setup();
		let start: (() => boolean) | undefined;
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		builder.replies = [
			async () => {
				expect(start?.()).toBe(true);
				setTimeout(release, 10);
				return { text: "", stopReason: "error" as const, error: "boom" };
			},
		];
		const summary = await runLoop({
			...base,
			task: "t",
			rounds: 2,
			onEarlyReview: (s) => void (s && (start = s)),
			onTurnStart: (role) => (role === "simplifier" ? gate : undefined),
		});
		expect(summary.stopped).toBe("error");
		expect(log).toEqual(["builder"]);
	});

	test("stopped before the review turn: the reviewerCleared flag is not consumed", async () => {
		const { log, base } = setup();
		const ctl = new AbortController();
		let asked = 0;
		await runLoop({
			...base,
			task: "t",
			rounds: 1,
			signal: ctl.signal,
			onTurnEnd: (role) => void (role === "builder" && ctl.abort()),
			reviewerCleared: () => (asked++, true),
		});
		expect(log).toEqual(["builder"]);
		expect(asked).toBe(0);
	});
});
