// Stop: interrupts turns (also with a permission prompt open or mid-loop) and leaves the session usable.
import { afterEach, expect, test } from "bun:test";
import { AcpBackend } from "../src/backends/acp.ts";
import { CONTINUE_NOTE, HANDOVER_NOTE } from "../src/loop.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import type { BackendKind, TurnResult } from "@zolbooo/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

process.env.OUROBOROS_ACP_CMD = `bun ${import.meta.dir}/mock-acp-agent.ts`;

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
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("stop with a permission request open ends the turn; the next message continues the same backend", async () => {
	const { session, builder, events } = setup();
	builder.replies = [
		async () => {
			await builder.opts!.askPermission!({ tool: "Bash", summary: "rm -rf" });
			return new Promise<TurnResult>(() => {}); // only interrupt() can end it
		},
	];
	const running = session.chat("builder", "go");
	await tick();
	expect(events.some((e) => e.type === "permission")).toBe(true);
	await session.stop();
	await running;
	expect(events.some((e) => e.type === "permission-resolved" && !e.allow)).toBe(true);
	expect(events.find((e) => e.type === "turn-end")).toMatchObject({ stopReason: "cancelled" });
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false });

	await session.chat("builder", "carry on");
	expect(builder.prompts.at(-1)).toBe("carry on");
	expect(builder.resets).toBe(0);
});

test("a stopped loop can be continued from the interrupted step", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["Built.", "hang", "Applied after continue.", "Applied 2."];
	simplifier.replies = ["1. cut a", "2. cut b"];
	const loop = session.startLoop("make it");
	while (builder.prompts.length < 2) await tick();
	expect(session.snapshot().loop).toBe(true);
	await session.stop();
	await loop;
	expect(events.findLast((e) => e.type === "loop-end")).toMatchObject({ stopped: "cancelled", rounds: 1 });
	expect(session.snapshot()).toMatchObject({ busy: false, loop: false, canContinueLoop: true });

	await session.continueLoop();
	// The interrupted apply step is re-run with the same suggestions, then the remaining round.
	expect(builder.prompts[2]).toStartWith(CONTINUE_NOTE);
	expect(builder.prompts[2]).toContain("1. cut a");
	expect(simplifier.prompts).toHaveLength(2);
	expect(builder.prompts[3]).toContain("2. cut b");
	expect(events.findLast((e) => e.type === "loop-end")).toMatchObject({ stopped: "max-rounds" });
	expect(session.snapshot().canContinueLoop).toBe(false);
	await expect(session.continueLoop()).rejects.toThrow(/no stopped loop/);
});

test("stop between loop turns does not start the next turn", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = [
		async (_p, on) => {
			on({ type: "text", text: "Built." });
			void session.stop(); // lands after this turn, before the review starts
			return { text: "Built.", stopReason: "end_turn" };
		},
	];
	await session.startLoop("make it");
	expect(simplifier.prompts).toEqual([]);
	expect(session.snapshot()).toMatchObject({ busy: false, canContinueLoop: true });
});

test("stop resolves at once even while the backend's turn keeps running", async () => {
	const { session, simplifier } = setup();
	// A turn that ignores interrupt for a long time; the fake still resolves send() via interrupt().
	simplifier.replies = ["hang"];
	const running = session.chat("simplifier", "review");
	await tick();
	const t0 = Date.now();
	await session.stop();
	await running;
	expect(Date.now() - t0).toBeLessThan(100);
	expect(session.snapshot().busy).toBe(false);
});

test("hand over stops the simplifier at once and passes its partial review to the builder", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["Built.", "Applied partial."];
	simplifier.replies = [
		async (_p, on) => {
			on({ type: "text", text: "1. cut a\n" });
			return new Promise<TurnResult>(() => {}); // only interrupt() can end it
		},
		"NO_SUGGESTIONS",
	];
	const loop = session.startLoop("make it");
	while (!session.snapshot().canHandOver) await tick();
	await session.handOver();
	await loop;
	expect(builder.prompts[1]).toContain(HANDOVER_NOTE);
	expect(builder.prompts[1]).toContain("1. cut a");
	expect(simplifier.prompts).toHaveLength(2); // the loop carried on with round 2
	expect(events.findLast((e) => e.type === "loop-end")).toMatchObject({ stopped: "no-suggestions" });
	expect(session.snapshot()).toMatchObject({ busy: false, canHandOver: false, canContinueLoop: false });
});

test("hand over with nothing written yet ends the reviews and finishes", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["Built.", "Finished."];
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (!session.snapshot().canHandOver) await tick();
	await session.handOver();
	await loop;
	expect(builder.prompts).toHaveLength(2); // build, then the finish turn
	expect(events.findLast((e) => e.type === "loop-end")).toMatchObject({ stopped: "no-suggestions" });
});

test("hand over is rejected when the simplifier isn't reviewing in a loop", async () => {
	const { session } = setup();
	await expect(session.handOver()).rejects.toThrow(/isn't reviewing/);
});

const acps: AcpBackend[] = [];
afterEach(async () => {
	await Promise.all(acps.splice(0).map((b) => b.close()));
});

test("ACP: interrupt before the session is up cancels the turn, and the session stays usable", async () => {
	const b = new AcpBackend({ role: "simplifier", cwd: import.meta.dir, model: "fake-large", readOnly: false });
	acps.push(b);
	const turn = b.send("SLOW", () => {});
	await b.interrupt(); // still connecting
	expect(await turn).toMatchObject({ stopReason: "cancelled" });

	const slow = b.send("SLOW", () => {});
	await Bun.sleep(300);
	await b.interrupt();
	expect(await slow).toMatchObject({ stopReason: "cancelled" });
	const after = await b.send("again", () => {});
	expect(after.text).toContain("echo: again");
});

test("ACP: interrupt returns at once, without waiting for the agent to acknowledge", async () => {
	const b = new AcpBackend({ role: "simplifier", cwd: import.meta.dir, model: "fake-large", readOnly: false });
	acps.push(b);
	await b.send("warm up", () => {});
	const slow = b.send("SLOW", () => {});
	await Bun.sleep(300);
	const t0 = Date.now();
	void b.interrupt();
	expect(await slow).toMatchObject({ stopReason: "cancelled" });
	expect(Date.now() - t0).toBeLessThan(100);
	const after = await b.send("again", () => {});
	expect(after.text).toContain("echo: again");
	expect(after.text).toContain("session=mock-1");
});
