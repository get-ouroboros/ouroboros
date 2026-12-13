// /ship: the delivery stage on demand, without review rounds.
import { expect, test } from "bun:test";
import { CONTINUE_TURN_NOTE, FINISH_PROMPTS, Session, type SessionEvent } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

function setup(o: { features?: { loop: boolean } } = {}) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, c) => {
			const b = new FakeBackend(kind, c.role, c.model, c.effort, [], c);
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
	session.subscribe((e) => events.push(e));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
/** The loop's finish prompt with ship's opener: the same steps, without claiming a loop ran. */
const shipPrompt = (loopPrompt: string) => loopPrompt.replace("The loop is finished.", "The user asked you to deliver your changes now.");

test("ship sends the finish steps to the builder as a chat turn, without a loop", async () => {
	const { session, builder, simplifier, events } = setup();
	for (const finish of ["multi", "pr"] as const) {
		session.setFinish(finish);
		await session.ship();
		expect(builder.prompts.at(-1)).toBe(shipPrompt(FINISH_PROMPTS[finish]));
	}
	expect(builder.prompts.at(-1)).not.toContain("The loop is finished");
	expect(simplifier.prompts).toEqual([]);
	expect(events.filter((e) => e.type === "phase").map((e) => (e as { text: string }).text)).toEqual(["Committing", "Opening the pull request"]);
	expect(events.some((e) => e.type === "loop-end")).toBe(false);
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false });
});

const CONVERSATION = "the way the user asked for in this conversation";

test("ship in custom mode delivers as the conversation asks, not as a stale loop task", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["Built.", "Applied.", "Applied."];
	simplifier.replies = ["1. a", "2. b"];
	await session.startLoop("add a parser");
	expect(builder.prompts).toHaveLength(4);
	await session.chat("builder", "now add a lexer and open a PR for it");
	session.setFinish("custom");
	await session.ship();
	expect(builder.prompts).toHaveLength(6);
	const prompt = builder.prompts.at(-1)!;
	expect(prompt).toStartWith("The user asked you to deliver your changes now.");
	expect(prompt).toContain(CONVERSATION);
	expect(prompt).not.toContain("Original task");
	expect(prompt).not.toContain("add a parser");
});

test("ship in custom mode without any loop points at the conversation", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "build X, then open a PR");
	session.setFinish("custom");
	await session.ship();
	expect(builder.prompts.at(-1)).toContain(CONVERSATION);
});

test("ship is refused while busy, in research mode, and without the loop feature", async () => {
	const a = setup();
	a.builder.replies = ["hang"];
	const running = a.session.chat("builder", "go");
	await tick();
	await expect(a.session.ship()).rejects.toThrow(/Wait for the running turn/);
	await a.session.stop();
	await running;

	const b = setup({ features: { loop: false } });
	await expect(b.session.ship()).rejects.toThrow(/loop is turned off/);

	const c = setup();
	await c.session.setResearch(true);
	await expect(c.session.ship()).rejects.toThrow(/Research mode/);
});

test("a ship turn is not a loop: stop cancels it, Continue resumes it, and the session stays usable", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang", "resumed", "after"];
	const shipping = session.ship();
	await tick();
	expect(session.snapshot()).toMatchObject({ busy: true, loop: false });
	await session.stop();
	await shipping;
	expect(events.find((e) => e.type === "turn-end")).toMatchObject({ stopReason: "cancelled" });
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false });
	expect(session.snapshot().roles.builder).toMatchObject({ canContinue: true });
	await session.continueTurn("builder");
	expect(builder.prompts.at(-1)).toBe(CONTINUE_TURN_NOTE);
	await session.chat("builder", "carry on");
	expect(builder.prompts.at(-1)).toBe("carry on");
});

test("ship drops a stopped loop's Continue only once it delivers", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const loop = session.startLoop("add a parser");
	await tick();
	await session.stop();
	await loop;
	expect(session.snapshot().canContinueLoop).toBe(true);

	builder.replies = ["hang"];
	const stopped = session.ship();
	await tick();
	await session.stop();
	await stopped;
	expect(session.snapshot().canContinueLoop).toBe(true);

	// A delivery that hit a limit or failed delivered nothing either.
	builder.replies = [{ text: "", stopReason: "max_turns" }, { text: "", stopReason: "error" }];
	await session.ship();
	expect(session.snapshot().canContinueLoop).toBe(true);
	await session.ship();
	expect(session.snapshot().canContinueLoop).toBe(true);

	builder.replies = ["Committed."];
	await session.ship();
	expect(session.snapshot().canContinueLoop).toBe(false);
});
