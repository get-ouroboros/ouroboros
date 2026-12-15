// continueTurn: picking up an agent's chat turn that was stopped, failed or cut off by a restart.
import { expect, test } from "bun:test";
import { CONTINUE_NOTE } from "../src/loop.ts";
import { CONTINUE_TURN_NOTE, Session, type SessionOptions } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

/** A fake that can rewind (for edit): a checkpoint is how many prompts it had. */
class RewindBackend extends FakeBackend {
	checkpoint() {
		return String(this.prompts.length);
	}
	async rewind(cp: string) {
		this.prompts.splice(Number(cp));
	}
}

function setup(restore?: SessionOptions["restore"]) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new RewindBackend(kind, o.role, o.model, o.effort, [], o);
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
		restore,
	});
	return { session, builder: created[0]!, simplifier: created[1]! };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

async function stopped() {
	const s = setup();
	s.builder.replies = ["hang", "Done."];
	const running = s.session.chat("builder", "go");
	await tick();
	await s.session.stop();
	await running;
	return s;
}

test("a stopped chat turn can be continued, once", async () => {
	const { session, builder } = await stopped();
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	expect(session.snapshot().roles.simplifier).not.toHaveProperty("canContinue");
	await session.continueTurn("builder");
	expect(builder.prompts.at(-1)).toContain(CONTINUE_TURN_NOTE);
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
	expect(session.history().some((e) => e.type === "info" && e.text === "Continuing the interrupted turn.")).toBe(true);
	await expect(session.continueTurn("builder")).rejects.toThrow("no interrupted turn");
});

test("a completed turn is not continuable", async () => {
	const { session, builder } = setup();
	builder.replies = ["Done."];
	await session.chat("builder", "go");
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
	await expect(session.continueTurn("builder")).rejects.toThrow("no interrupted turn");
});

test("a turn still open when the transcript was saved is continuable after restore", () => {
	const { session } = setup({
		events: [
			{ type: "turn-start", role: "builder", turn: 1 },
			{ type: "turn-start", role: "simplifier", turn: 2 },
			{ type: "turn-end", role: "simplifier", turn: 2, stopReason: "end_turn" },
		],
	});
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	expect(session.snapshot().roles.simplifier).not.toHaveProperty("canContinue");
});

test("reset clears the flag", async () => {
	const { session } = await stopped();
	await session.reset();
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

test("a new message clears the flag", async () => {
	const { session, builder } = await stopped();
	await session.chat("builder", "something else");
	expect(builder.prompts.at(-1)).toBe("something else");
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

test("a cancelled turn saved with canContinue is continuable after restore", () => {
	const { session } = setup({
		events: [
			{ type: "turn-start", role: "builder", turn: 1 },
			{ type: "turn-end", role: "builder", turn: 1, stopReason: "cancelled", canContinue: true },
		],
	});
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
});

test("a stopped turn is continuable again after a restart", async () => {
	const { session } = await stopped();
	expect(setup({ events: session.history() }).session.snapshot().roles.builder?.canContinue).toBe(true);
});

test("a role whose conversation isn't resumed can't continue its turn after restore", () => {
	const { session } = setup({
		events: [
			{ type: "turn-start", role: "builder", turn: 1 },
			{ type: "turn-start", role: "simplifier", turn: 2 },
		],
		resumed: ["simplifier"],
	});
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
	expect(session.snapshot().roles.simplifier?.canContinue).toBe(true);
	// The closing turn-end records it, so a later restart (with the role resumed) doesn't offer it either.
	expect(setup({ events: session.history() }).session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

test("a stopped loop offers Continue loop, not Continue, also after a restart", async () => {
	const { session, simplifier } = setup();
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (session.snapshot().roles.simplifier?.turn === undefined) await tick();
	await session.stop();
	await loop;
	const s = session.snapshot();
	expect(s.canContinueLoop).toBe(true);
	expect(s.roles.builder).not.toHaveProperty("canContinue");
	expect(s.roles.simplifier).not.toHaveProperty("canContinue");
	expect(setup({ events: session.history() }).session.snapshot().roles.simplifier).not.toHaveProperty("canContinue");
});

test("a handed-over review is not continuable, also after a restart", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["Built.", "Finished."];
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (!session.snapshot().canHandOver) await tick();
	await session.handOver();
	await loop;
	expect(session.snapshot().roles.simplifier).not.toHaveProperty("canContinue");
	expect(setup({ events: session.history() }).session.snapshot().roles.simplifier).not.toHaveProperty("canContinue");
});

test("a stopped finish turn (after the loop's reviews) is continuable", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["Built.", "hang"];
	simplifier.replies = ["NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	while (builder.prompts.length < 2) await tick();
	await session.stop();
	await loop;
	const s = session.snapshot();
	expect(s.canContinueLoop).toBe(false);
	expect(s.roles.builder?.canContinue).toBe(true);
});

test("continueTurn is refused while the role works or a loop runs", async () => {
	const { session, builder, simplifier } = await stopped();
	builder.replies = ["hang"];
	const running = session.chat("builder", "again");
	await tick();
	await expect(session.continueTurn("builder")).rejects.toThrow("busy");
	await session.stop();
	await running;
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	await tick();
	await expect(session.continueTurn("builder")).rejects.toThrow("loop is running");
	await session.stop();
	await loop;
});

test("editing a message clears the flag", async () => {
	const { session, builder } = await stopped();
	const mid = session.history().find((e) => e.type === "user" && e.source === "chat")!;
	await session.edit("builder", (mid as { mid: string }).mid, "go again");
	expect(builder.prompts.at(-1)).toBe("go again");
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

test("switching to another backend clears the flag; changing the model within one keeps it", async () => {
	const { session } = await stopped();
	await session.setModel("builder", "claude:sonnet");
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	await session.setModel("builder", "agy:gemini");
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

const HINT = "Send /continue to pick up where it left off.";
const failed = { text: "", stopReason: "error", error: "connection lost" };

test("a turn the backend ended in error is continuable, with a hint after the error", async () => {
	const { session, builder } = setup();
	builder.replies = [failed, "Done."];
	await session.chat("builder", "go");
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	const types = session.history().map((e) => (e.type === "info" && e.text === HINT ? "hint" : e.type));
	expect(types.slice(-3)).toEqual(["turn-end", "error", "hint"]);
	expect(session.history().find((e) => e.type === "turn-end")).toMatchObject({ stopReason: "error", canContinue: true });
	expect(setup({ events: session.history() }).session.snapshot().roles.builder?.canContinue).toBe(true);
	await session.continueTurn("builder");
	expect(builder.prompts.at(-1)).toContain(CONTINUE_TURN_NOTE);
	expect(session.snapshot().roles.builder).not.toHaveProperty("canContinue");
});

test("a turn whose send threw is continuable", async () => {
	const { session, builder } = setup();
	builder.replies = [() => Promise.reject(new Error("socket hang up")), "Done."];
	await session.chat("builder", "go");
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	const types = session.history().map((e) => (e.type === "info" && e.text === HINT ? "hint" : e.type));
	expect(types.slice(-3)).toEqual(["turn-end", "error", "hint"]);
	await session.continueTurn("builder");
	expect(builder.prompts.at(-1)).toContain(CONTINUE_TURN_NOTE);
});

test("a stopped turn gets no /continue hint", async () => {
	const { session } = await stopped();
	expect(session.history().some((e) => e.type === "info" && e.text === HINT)).toBe(false);
});

test("a loop step that failed offers Continue loop and re-runs the step", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["Built.", failed, "Applied.", "Applied 2."];
	simplifier.replies = ["1. cut a", "2. cut b"];
	await session.startLoop("make it");
	const s = session.snapshot();
	expect(s.canContinueLoop).toBe(true);
	expect(s.roles.builder).not.toHaveProperty("canContinue");
	expect(session.history().some((e) => e.type === "info" && e.text === HINT)).toBe(false);
	await session.continueLoop();
	expect(builder.prompts[2]).toStartWith(CONTINUE_NOTE);
	expect(builder.prompts[2]).toContain("1. cut a");
	expect(session.snapshot().canContinueLoop).toBe(false);
});

test("a loop step whose send threw offers Continue loop and re-runs the step", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["Built.", () => Promise.reject(new Error("socket hang up")), "Applied.", "Applied 2."];
	simplifier.replies = ["1. cut a", "2. cut b"];
	await session.startLoop("make it");
	expect(session.snapshot().canContinueLoop).toBe(true);
	expect(session.history().some((e) => e.type === "error" && e.role === "builder" && e.message === "socket hang up")).toBe(true);
	expect(session.history().findLast((e) => e.type === "loop-end")).toMatchObject({ stopped: "error", rounds: 1 });
	await session.continueLoop();
	expect(builder.prompts[2]).toStartWith(CONTINUE_NOTE);
	expect(builder.prompts[2]).toContain("1. cut a");
});

for (const [name, reply] of [
	["returned an error", failed],
	["threw", () => Promise.reject(new Error("socket hang up"))],
] as const) {
	test(`a delivery turn that ${name} is continuable, with a hint`, async () => {
		const { session, builder, simplifier } = setup();
		session.setRounds(1);
		builder.replies = ["Built.", "Applied.", reply, "Done."];
		simplifier.replies = ["1. cut a"];
		await session.startLoop("make it");
		expect(builder.prompts).toHaveLength(3);
		expect(session.snapshot().roles.builder?.canContinue).toBe(true);
		expect(session.history().some((e) => e.type === "info" && e.text === HINT)).toBe(true);
		await session.continueTurn("builder");
		expect(builder.prompts.at(-1)).toContain(CONTINUE_TURN_NOTE);
	});
}

test("after a failed turn, queued /after messages wait and a queued /tag is cancelled", async () => {
	const { session, builder } = setup();
	let fail!: () => void;
	builder.replies = [() => new Promise((_, reject) => (fail = () => reject(new Error("socket hang up")))), "Done."];
	const running = session.chat("builder", "go");
	await tick();
	await session.after("builder", "then this");
	await session.after("builder", "/tag push");
	fail();
	await running;
	expect(builder.prompts).toHaveLength(1);
	expect(session.snapshot().roles.builder?.canContinue).toBe(true);
	expect(session.history().some((e) => e.type === "info" && e.text.includes("queued /tag was cancelled"))).toBe(true);
	await session.continueTurn("builder");
	expect(builder.prompts.at(-1)).toContain(CONTINUE_TURN_NOTE);
	expect(builder.prompts.at(-1)).toContain("then this");
});
