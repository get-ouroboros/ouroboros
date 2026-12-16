import { expect, test } from "bun:test";
import { FINISH_PROMPTS, formatAnswers, forwardNote, Session, type SessionEvent, type BtwEvent } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend, noTs } from "./fake-backend.ts";

const parseSpec = (spec: string) => {
	const [kind, model] = spec.split(":") as [BackendKind, string];
	return { kind, model };
};

function setup(historyLimit?: number, generateTitle?: (text: string, cwd: string) => Promise<string | undefined>, onArchive?: (a: { role: string; events: SessionEvent[] }) => void) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus", effort: "low" },
		simplifier: { spec: "agy:gemini" },
		rounds: 2,
		historyLimit,
		generateTitle,
		onArchive,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, created, builder, simplifier, events };
}

test("chat goes to the chosen role and emits a tagged turn", async () => {
	const { session, builder, simplifier, events } = setup();
	await session.chat("simplifier", "hello");
	expect(simplifier.prompts).toEqual(["hello"]);
	expect(builder.prompts).toEqual([]);
	const turnEvents = events.filter((e) => e.type !== "state");
	expect(turnEvents).toEqual([
		{ type: "user", role: "simplifier", text: "hello", source: "chat" },
		{ type: "turn-start", role: "simplifier", turn: 1 },
		{ type: "agent", role: "simplifier", turn: 1, event: { type: "text", text: "ok" } },
		{ type: "turn-end", role: "simplifier", turn: 1, stopReason: "end_turn", costUsd: undefined },
	]);
	expect(session.snapshot().busy).toBe(false);
});

test("one turn per backend; the other role can chat meanwhile", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	expect(session.snapshot().roles.builder!.turn).toBe(1);
	await expect(session.chat("builder", "again")).rejects.toThrow(/builder is busy/);
	await session.chat("simplifier", "meanwhile");
	await session.stop();
	await running;
	expect(session.snapshot().busy).toBe(false);
});

test("same-kind model change keeps the backend; cross-kind replaces it", async () => {
	const { session, created, builder, events } = setup();
	await session.setModel("builder", "claude:sonnet");
	expect(created.length).toBe(2);
	expect(builder.getModel()).toBe("sonnet");
	expect(builder.closed).toBe(false);

	await session.setModel("builder", "agy:gemini-pro");
	expect(created.length).toBe(3);
	expect(builder.closed).toBe(true);
	const fresh = created[2]!;
	expect(fresh.kind).toBe("agy");
	expect(fresh.opts?.effort).toBeUndefined();
	expect(session.snapshot().roles.builder).toMatchObject({ kind: "agy", spec: "agy:gemini-pro", effortSupported: false });
	expect(events.some((e) => e.type === "info" && /conversation was lost/.test(e.text))).toBe(true);

	await session.setModel("builder", "agy:gemini-pro-low");
	expect(session.snapshot().roles.builder).toMatchObject({ effort: "low", effortSupported: true });
	await session.setEffort("builder", "high");
	expect(session.snapshot().roles.builder).toMatchObject({ spec: "agy:gemini-pro-high", effort: "high" });

	// Claude keeps the effort the Gemini model ran at; without one, the role's configured effort.
	await session.setModel("builder", "claude:opus");
	expect(created[3]!.opts?.effort).toBe("high");
	await session.setModel("builder", "agy:gemini-pro");
	await session.setModel("builder", "claude:opus");
	expect(created[5]!.opts?.effort).toBe("low");
});

test("a simplifier switched from Gemini to Claude keeps the Gemini effort, and has none without one", async () => {
	const { session, created } = setup();
	await session.setModel("simplifier", "agy:gemini-4-neon-medium");
	await session.setModel("simplifier", "claude:opus");
	expect(created.at(-1)!.opts?.effort).toBe("medium");
	await session.setModel("simplifier", "agy:gemini-pro");
	await session.setModel("simplifier", "claude:opus");
	expect(created.at(-1)!.opts?.effort).toBeUndefined();
});

test("chat can switch model and effort before sending (resend with other settings)", async () => {
	const { session, builder, events } = setup();
	await session.chat("builder", "again", undefined, { spec: "claude:sonnet", effort: "max" });
	expect(builder.getModel()).toBe("sonnet");
	expect(builder.getEffort()).toBe("max");
	expect(builder.prompts).toEqual(["again"]);
	const kinds = events.filter((e) => e.type === "info" || e.type === "user").map((e) => e.type);
	expect(kinds).toEqual(["info", "info", "user"]);
	// Unchanged settings send no notes.
	events.length = 0;
	await session.chat("builder", "once more", undefined, { spec: "claude:sonnet", effort: "max" });
	expect(events.some((e) => e.type === "info")).toBe(false);
	await expect(session.chat("builder", " ", undefined, { spec: "claude:opus" })).rejects.toThrow(/Empty/);
	expect(builder.getModel()).toBe("sonnet");
});

test("effort errors from the backend surface; rounds are validated", async () => {
	const { session } = setup();
	await expect(session.setEffort("simplifier", "high")).rejects.toThrow(/agy model id/);
	await session.setEffort("builder", "high");
	expect(session.snapshot().roles.builder!.effort).toBe("high");
	session.setRounds(4);
	expect(session.snapshot().rounds).toBe(4);
	expect(() => session.setRounds(-1)).toThrow();
	expect(session.snapshot().finish).toBe("multi");
	session.setFinish("pr");
	expect(session.snapshot().finish).toBe("pr");
	expect(() => session.setFinish("merge" as never)).toThrow(/Finish must be one of/);
	expect(() => session.setFinish("commit" as never)).toThrow(/Finish must be one of multi, pr, custom/);
});

test("a running loop rejects chat; stop ends it", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang"];
	const loop = session.startLoop("make it");
	expect(session.snapshot().loop).toBe(true);
	await expect(session.chat("simplifier", "hi")).rejects.toThrow(/loop is running/);
	await expect(session.startLoop("again")).rejects.toThrow();
	await session.stop();
	await loop;
	expect(events.find((e) => e.type === "loop-end")).toMatchObject({ stopped: "cancelled" });
	expect(session.snapshot()).toMatchObject({ loop: false, busy: false, lastTask: "make it" });
});

test("loop without a task reviews the builder's earlier work", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["I added parser.ts"];
	await session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop();
	expect(builder.prompts).toEqual(["add a parser", FINISH_PROMPTS.multi]);
	expect(simplifier.prompts[0]).toContain("I added parser.ts");
});

test("review instructions reach the simplifier and show as a review user event", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["I added parser.ts"];
	await session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startReview("  focus on the auth module ");
	expect(simplifier.prompts[0]).toContain("focus on the auth module");
	expect(events.filter((e) => e.type === "user" && e.source === "review")).toEqual([
		{ type: "user", role: "simplifier", text: "focus on the auth module", source: "review" },
	]);
});

test("review instructions title an untitled session, but not one already titled", async () => {
	const asked: string[] = [];
	const { session, simplifier } = setup(undefined, async (text) => (asked.push(text), `T ${asked.length}`));
	simplifier.replies = ["NO_SUGGESTIONS", "NO_SUGGESTIONS", "NO_SUGGESTIONS"];
	await session.startReview("   ");
	expect(asked).toEqual([]);
	await session.startReview(" focus on the auth module ");
	await Bun.sleep(0);
	expect(asked).toEqual(["Review the existing changes: focus on the auth module"]);
	expect(session.snapshot().title).toBe("T 1");
	await session.startReview("check the tests");
	await Bun.sleep(0);
	expect(asked.length).toBe(1);
	expect(session.snapshot().title).toBe("T 1");
});

test("review without instructions emits no review user event", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["I added parser.ts"];
	await session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS", "NO_SUGGESTIONS", "NO_SUGGESTIONS"];
	await session.startReview("");
	await session.startReview("   ");
	await session.startLoop();
	expect(events.some((e) => e.type === "user" && e.source === "review")).toBe(false);
});

test("review is refused with zero rounds or in research mode, before anything is emitted", async () => {
	const { session, simplifier, events } = setup();
	session.setRounds(0);
	const n = events.length;
	await expect(session.startReview("x")).rejects.toThrow(/rounds is set to 0/);
	await expect(session.startLoop()).rejects.toThrow(/rounds is set to 0/);
	expect(events.length).toBe(n);
	expect(simplifier.prompts).toEqual([]);
	session.setRounds(2);
	session.setResearch(true);
	await expect(session.startReview("x")).rejects.toThrow(/Research mode is on/);
	expect(events.some((e) => e.type === "user" && e.source === "review")).toBe(false);
});

test("a failed builder turn's error text is not the message a later review reads", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["I added parser.ts", { text: "Checking.\n⚠ NOT_FOUND (code 404): Requested entity was not found.", stopReason: "error" }];
	await session.chat("builder", "add a parser");
	await session.chat("builder", "and tests");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop();
	expect(simplifier.prompts[0]).toContain("I added parser.ts");
	expect(simplifier.prompts[0]).not.toContain("NOT_FOUND");
});

const QUOTA_LINE = "⚠ Individual quota reached. Resets in 20h38m.";
const quotaFailure = { text: QUOTA_LINE, stopReason: "error", error: "opencode: Individual quota reached. Resets in 20h38m." };

test("a chat turn that failed with a named error reports it once, after the turn ends", async () => {
	const { session, builder, events } = setup();
	builder.replies = [quotaFailure];
	await session.chat("builder", "go");
	const tail = events.filter((e) => e.type === "turn-end" || e.type === "error");
	expect(tail).toEqual([expect.objectContaining({ type: "turn-end", role: "builder", stopReason: "error" }), { type: "error", role: "builder", message: quotaFailure.error }]);
});

test("a reviewer that fails on a usage limit stops the loop with one error, and nothing goes to the builder", async () => {
	const { session, builder, simplifier, events } = setup();
	simplifier.replies = [quotaFailure];
	await session.startLoop("make it");
	expect(events.filter((e) => e.type === "error")).toEqual([{ type: "error", role: "simplifier", message: quotaFailure.error }]);
	expect(events.find((e) => e.type === "loop-end")).toMatchObject({ stopped: "error" });
	expect(builder.prompts).toEqual(["make it"]);
	expect(simplifier.prompts).toHaveLength(1);
});

test("a side chat turn that failed with a named error ends with that error", async () => {
	const { session, created } = setup();
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	await session.btw("builder", "q");
	created[2]!.replies = [quotaFailure];
	await session.btw("builder", "again");
	expect(btwEvents.at(-1)).toEqual({ type: "btw", kind: "end", role: "builder", stopReason: "error", error: quotaFailure.error });
});

test("a finished loop ends with a builder turn that commits or opens a PR, per the finish setting", async () => {
	const { session, builder, simplifier, events } = setup();
	simplifier.replies = ["NO_SUGGESTIONS", "NO_SUGGESTIONS"];
	await session.startLoop("add a parser");
	expect(builder.prompts).toEqual(["add a parser", FINISH_PROMPTS.multi]);
	expect(events).toContainEqual({ type: "phase", text: "Committing", role: "builder" });
	session.setFinish("pr");
	builder.replies = ["built", "https://example.com/pr/1"];
	await session.startLoop("add more");
	expect(builder.prompts.slice(2)).toEqual(["add more", FINISH_PROMPTS.pr]);
	expect(events).toContainEqual({ type: "phase", text: "Opening the pull request", role: "builder" });
	expect(events.filter((e) => e.type === "turn-start" && e.role === "builder")).toHaveLength(4);
});

test("custom finish hands the builder the task, which says how to deliver", async () => {
	const { session, builder, simplifier, events } = setup();
	session.setFinish("custom");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("add a parser, then open a draft PR");
	expect(builder.prompts[1]).toContain(FINISH_PROMPTS.custom);
	expect(builder.prompts[1]).toContain("open a draft PR");
	expect(events).toContainEqual({ type: "phase", text: "Delivering the changes", role: "builder" });
});

test("custom finish after a /review with no loop task delivers as the conversation asks", async () => {
	const { session, builder, simplifier } = setup();
	session.setFinish("custom");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startReview();
	const prompt = builder.prompts.at(-1)!;
	expect(prompt).toStartWith("The loop is finished.");
	expect(prompt).toContain("the way the user asked for in this conversation");
	expect(prompt).not.toContain("Original task");
});

test("multi-commit finish asks for separate atomic commits", async () => {
	const { session, builder, simplifier } = setup();
	session.setFinish("pr");
	session.setFinish("multi");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("add a parser");
	expect(builder.prompts[1]).toBe(FINISH_PROMPTS.multi);
});

test("a stopped loop skips the finish turn", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["hang"];
	const p = session.startLoop("t");
	await Bun.sleep(5);
	await session.stop();
	await p;
	expect(builder.prompts).toEqual(["t"]);
	expect(simplifier.prompts).toEqual([]);
});

test("permission requests are broadcast, answerable, and denied on stop", async () => {
	const { session, builder, events } = setup();
	const answers: unknown[] = [];
	const ask = async () => {
		answers.push(await builder.opts!.askPermission!({ tool: "Bash", summary: "rm -rf build" }));
		return { text: "", stopReason: "end_turn" };
	};
	builder.replies = [ask, ask];

	const first = session.chat("builder", "go");
	const req = events.find((e) => e.type === "permission");
	expect(req).toMatchObject({ role: "builder", tool: "Bash", summary: "rm -rf build" });
	session.answerPermission((req as { id: string }).id, true);
	await first;

	const second = session.chat("builder", "go again");
	await session.stop();
	await second;
	expect(answers).toEqual([true, false]);
	expect(events.filter((e) => e.type === "permission-resolved").map((e) => (e as { allow: boolean }).allow)).toEqual([true, false]);
	expect(() => session.answerPermission("nope", true)).toThrow();
});

test("waiting reports an unanswered question or permission request", async () => {
	const { session, builder, events } = setup();
	builder.replies = [
		async () => {
			const asked = builder.opts!.askQuestion!([{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] as never);
			const allowed = builder.opts!.askPermission!({ tool: "Bash", summary: "ls" });
			await Promise.all([asked, allowed]);
			return { text: "", stopReason: "end_turn" };
		},
	];
	expect(session.waiting).toBeUndefined();
	const turn = session.chat("builder", "go");
	for (let i = 0; i < 50 && !events.some((e) => e.type === "permission"); i++) await Bun.sleep(1);
	expect(session.waiting).toEqual({ kind: "question" });
	session.answerQuestion((events.find((e) => e.type === "question") as { id: string }).id, undefined);
	expect(session.waiting).toEqual({ kind: "permission", detail: "Permission: Bash · ls" });
	session.answerPermission((events.find((e) => e.type === "permission") as { id: string }).id, true);
	expect(session.waiting).toBeUndefined();
	await turn;
});

test("history merges text deltas, skips state, and is bounded", async () => {
	const { session, builder } = setup();
	builder.replies = [
		async (_p, onEvent) => {
			for (const t of ["a", "b", "c"]) onEvent({ type: "text", text: t });
			onEvent({ type: "tool", id: "1", name: "Edit", summary: "x.ts", status: "started" });
			onEvent({ type: "text", text: "d" });
			return { text: "abcd", stopReason: "end_turn" };
		},
	];
	await session.chat("builder", "hi");
	const h = session.history();
	expect(h.some((e) => e.type === "state")).toBe(false);
	expect(h.filter((e) => e.type === "agent").map((e) => (e as { event: unknown }).event)).toEqual([
		{ type: "text", text: "abc" },
		{ type: "tool", id: "1", name: "Edit", summary: "x.ts", status: "started" },
		{ type: "text", text: "d" },
	]);

	const small = setup(3);
	await small.session.chat("builder", "one");
	await small.session.chat("builder", "two");
	expect(small.session.history().length).toBe(3);
	expect(small.session.history().at(-1)).toMatchObject({ type: "turn-end", turn: 2 });
});

test("reset and close", async () => {
	const { session, builder, simplifier } = setup();
	await session.reset();
	expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	expect(Object.keys(await session.listModels()).toSorted()).toEqual(["agy", "claude"]);
	await session.close();
	expect(builder.closed && simplifier.closed).toBe(true);
});

test("/clear resets only the sending agent and its history", async () => {
	const { session, builder, simplifier, events } = setup();
	await session.chat("builder", "hi");
	await session.chat("simplifier", "hey");
	await session.chat("builder", "  /clear ");
	expect([builder.resets, simplifier.resets]).toEqual([1, 0]);
	expect(events.filter((e) => e.type === "cleared")).toEqual([{ type: "cleared", role: "builder" }]);
	const users = session.history().filter((e) => "role" in e && e.type === "user");
	expect(users.map((e) => (e as { role: string }).role)).toEqual(["simplifier"]);
	await session.chat("simplifier", "/clear");
	expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	expect(session.history().some((e) => "role" in e && e.type === "user")).toBe(false);
});

test("/clear-all resets both agents and clears their history", async () => {
	const { session, builder, simplifier, events } = setup();
	await session.chat("builder", "hi");
	await session.chat("simplifier", "hey");
	await session.chat("simplifier", "  /clear-all ");
	expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	expect(events).toContainEqual({ type: "cleared", role: "builder" });
	expect(events).toContainEqual({ type: "cleared", role: "simplifier" });
	expect(session.history().some((e) => "role" in e && e.type === "user")).toBe(false);
});

test("/ca is an alias for /clear-all", async () => {
	const { session, builder, simplifier } = setup();
	await session.chat("builder", "hi");
	await session.chat("builder", "/ca");
	expect([builder.resets, simplifier.resets]).toEqual([1, 1]);
	expect(session.history().some((e) => "role" in e && e.type === "user")).toBe(false);
});

test("/clear works while the other agent is busy; /clear-all is refused", async () => {
	const { session, builder, simplifier } = setup();
	await session.chat("builder", "hi");
	simplifier.replies.push("hang");
	void session.chat("simplifier", "side");
	await session.chat("builder", "/clear");
	expect(builder.resets).toBe(1);
	await expect(session.chat("builder", "/clear-all")).rejects.toThrow("busy");
	expect(simplifier.resets).toBe(0);
	await session.stop();
});

test("steer is injected into the running turn", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "also add tests");
	expect(builder.steered).toEqual(["also add tests"]);
	expect(events).toContainEqual({ type: "user", role: "builder", text: "also add tests", source: "steer", id: "s1", queued: false, turn: 1 });
	await session.stop();
	await running;
	expect(builder.prompts).toEqual(["build"]);
});

test("steer the backend can't take is queued and sent as a follow-up turn", async () => {
	const { session, simplifier, events } = setup();
	simplifier.canSteer = false;
	let finish!: () => void;
	simplifier.replies = [() => new Promise((r) => (finish = () => r({ text: "first", stopReason: "end_turn" }))), "second"];
	const running = session.chat("simplifier", "review");
	await session.steer("simplifier", "focus on src/");
	expect(events).toContainEqual({ type: "user", role: "simplifier", text: "focus on src/", source: "steer", id: "s1", queued: true, turn: 1 });
	expect(events.some((e) => e.type === "info")).toBe(false);
	finish();
	await running;
	expect(events).toContainEqual({ type: "steer-delivered", role: "simplifier", ids: ["s1"], turn: 2 });
	expect(simplifier.prompts).toEqual(["review", "Note from the user, sent while you were working:\nfocus on src/"]);
	expect(events.filter((e) => e.type === "turn-end")).toHaveLength(2);
	expect(session.snapshot().busy).toBe(false);
	// The queue is drained: the next prompt has no note.
	await session.chat("simplifier", "again");
	expect(simplifier.prompts.at(-1)).toBe("again");
});

test("steer to a subagent asks the main agent to forward it, and the event keeps the user's text", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	const to = { id: "tool-1", agentId: "a42", name: "explorer" };
	await session.steer("builder", "look in lib/ too", undefined, to);
	expect(builder.steered).toEqual([forwardNote(to, "look in lib/ too")]);
	expect(builder.steered[0]).toContain("agentId a42");
	expect(builder.steered[0]).toEndWith("\n\nlook in lib/ too");
	expect(events).toContainEqual({ type: "user", role: "builder", text: "look in lib/ too", source: "steer", id: "s1", queued: false, turn: 1, to });
	await session.stop();
	await running;
});

test("queued steer to a subagent without an agentId is forwarded on the next prompt", async () => {
	const { session, simplifier, events } = setup();
	simplifier.canSteer = false;
	let finish!: () => void;
	simplifier.replies = [() => new Promise((r) => (finish = () => r({ text: "first", stopReason: "end_turn" }))), "second"];
	const running = session.chat("simplifier", "review");
	await session.steer("simplifier", "stop early", undefined, { id: "tool-2", name: "checker", bogus: 1 });
	expect(events).toContainEqual({ type: "user", role: "simplifier", text: "stop early", source: "steer", id: "s1", queued: true, turn: 1, to: { id: "tool-2", name: "checker" } });
	finish();
	await running;
	expect(simplifier.prompts[1]).toContain("subagent checker, which has no agentId yet");
	expect(simplifier.prompts[1]).toEndWith("\n\nstop early");
});

test("queued steer is prepended to the next loop prompt, and cleared on reset", async () => {
	const { session, builder } = setup();
	builder.canSteer = false;
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "use tabs");
	await session.steer("builder", "and no deps");
	// Stopping the turn doesn't start a follow-up; the notes wait for the next prompt.
	await session.stop();
	await running;
	expect(builder.prompts).toEqual(["build"]);
	builder.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("task");
	expect(builder.prompts[1]).toBe(
		"Note from the user, sent while you were working:\nuse tabs\n\nNote from the user, sent while you were working:\nand no deps\n\ntask",
	);
	builder.replies = ["hang"];
	const again = session.chat("builder", "more");
	await session.steer("builder", "dropped");
	await session.stop();
	await again;
	await session.reset();
	await session.chat("builder", "fresh");
	expect(builder.prompts.at(-1)).toBe("fresh");
});

/** Text deltas and steer markers, in order. */
function order(list: SessionEvent[]): string[] {
	return list.flatMap((e) => (e.type === "agent" && e.event.type === "text" ? [e.event.text] : e.type === "user" && e.source === "steer" ? [`steer@${e.turn}`] : []));
}

test("a steer sits between the turn's output before and after it, in events and history", async () => {
	const { session, builder, events } = setup();
	let resume!: () => void;
	builder.replies = [
		async (_p, onEvent) => {
			onEvent({ type: "text", text: "before" });
			await new Promise<void>((r) => (resume = r));
			onEvent({ type: "text", text: "after" });
			return { text: "before after", stopReason: "end_turn" };
		},
	];
	const running = session.chat("builder", "build");
	await Bun.sleep(0);
	await session.steer("builder", "also add tests");
	resume();
	await running;
	expect(order(events)).toEqual(["before", "steer@1", "after"]);
	// Replay on reload: the text deltas on either side of the steer are not merged across it.
	expect(order(session.history())).toEqual(["before", "steer@1", "after"]);
});

test("a queued steer is delivered with the turn that carries it", async () => {
	const { session, simplifier, events } = setup();
	simplifier.canSteer = false;
	let finish!: () => void;
	simplifier.replies = [() => new Promise((r) => (finish = () => r({ text: "first", stopReason: "end_turn" }))), "second"];
	const running = session.chat("simplifier", "review");
	await session.steer("simplifier", "focus");
	finish();
	await running;
	const seq = events.filter((e) => e.type !== "state").map((e) => (e.type === "agent" ? `agent@${e.turn}` : "turn" in e && e.turn !== undefined ? `${e.type}@${e.turn}` : e.type));
	expect(seq).toEqual(["user", "turn-start@1", "user@1", "turn-end@1", "turn-start@2", "steer-delivered@2", "agent@2", "turn-end@2"]);
});

test("steer when idle is rejected", async () => {
	const { session } = setup();
	await expect(session.steer("builder", "hi")).rejects.toThrow("The builder is not working; send a normal message.");
});

test("tool details pass through to agent events", async () => {
	const { session, builder, events } = setup();
	const tool = { type: "tool", id: "t1", name: "Bash", summary: "ls", parentId: "p0" } as const;
	builder.replies = [
		async (_p, onEvent) => {
			onEvent({ ...tool, status: "started", input: { command: "ls" } });
			onEvent({ ...tool, status: "completed", output: "a\nb" });
			return { text: "", stopReason: "end_turn" };
		},
	];
	await session.chat("builder", "go");
	const toolEvents = events.flatMap((e) => (e.type === "agent" && e.event.type === "tool" ? [e.event] : []));
	expect(toolEvents).toEqual([
		{ ...tool, status: "started", input: { command: "ls" } },
		{ ...tool, status: "completed", output: "a\nb" },
	]);
	expect(session.history().filter((e) => e.type === "agent" && e.event.type === "tool")).toHaveLength(2);
});

test("send now interrupts the chat turn and sends the queued steers at once", async () => {
	const { session, simplifier, events } = setup();
	simplifier.canSteer = false;
	simplifier.replies = ["hang", "noted"];
	const running = session.chat("simplifier", "review");
	await session.steer("simplifier", "stop, look at src/ only");
	await session.sendNow("simplifier");
	await running;
	expect(simplifier.prompts).toEqual(["review", "Note from the user, sent while you were working:\nstop, look at src/ only"]);
	expect(events.filter((e) => e.type === "turn-end").map((e) => e.type === "turn-end" && e.stopReason)).toEqual(["cancelled", "end_turn"]);
	expect(session.snapshot().busy).toBe(false);
	await expect(session.sendNow("simplifier")).rejects.toThrow("Nothing is waiting to be sent.");
});

test("a queued steer can be cancelled before it is delivered", async () => {
	const { session, simplifier, events } = setup();
	simplifier.canSteer = false;
	simplifier.replies = ["hang", "noted"];
	const running = session.chat("simplifier", "review");
	await session.steer("simplifier", "first");
	await session.steer("simplifier", "second");
	await session.cancelSteer("simplifier", "s1");
	expect(events).toContainEqual({ type: "steer-cancelled", role: "simplifier", id: "s1" });
	await expect(session.cancelSteer("simplifier", "s1")).rejects.toThrow("already sent");
	await session.sendNow("simplifier");
	await running;
	expect(simplifier.prompts).toEqual(["review", "Note from the user, sent while you were working:\nsecond"]);
	await expect(session.cancelSteer("simplifier", "s2")).rejects.toThrow("already sent");
});

test("a steer the backend took but the model has not received can be cancelled", async () => {
	const { session, builder, events } = setup();
	builder.trackSteers = true;
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "never mind");
	await session.cancelSteer("builder", "s1");
	expect(events).toContainEqual({ type: "steer-cancelled", role: "builder", id: "s1" });
	await Promise.resolve();
	expect(events.some((e) => e.type === "steer-undelivered")).toBe(false);
	await expect(session.cancelSteer("builder", "s1")).rejects.toThrow("already sent");
	await session.stop();
	await running;
});

test("cancelling a tracked steer fails once the model has received it", async () => {
	const { session, builder, events } = setup();
	builder.trackSteers = true;
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "also tests");
	builder.steerDeliveries[0]!.resolve(true);
	await new Promise((r) => setTimeout(r, 0));
	expect(events).toContainEqual({ type: "steer-delivered", role: "builder", ids: ["s1"] });
	await expect(session.cancelSteer("builder", "s1")).rejects.toThrow("already sent");
	await session.steer("builder", "second");
	builder.cancelResult = false;
	await expect(session.cancelSteer("builder", "s2")).rejects.toThrow("already sent");
	expect(events.some((e) => e.type === "steer-cancelled")).toBe(false);
	await session.stop();
	await running;
});

test("a delivery settling while a cancel is in flight is replayed when the cancel fails, dropped when it works", async () => {
	for (const cancelOk of [false, true]) {
		const { session, builder, events } = setup();
		builder.trackSteers = true;
		builder.replies = ["hang"];
		const gate = Promise.withResolvers<void>();
		const running = session.chat("builder", "build");
		await session.steer("builder", "tweak");
		const d = builder.steerDeliveries[0]!;
		builder.steerCancel = async () => {
			await gate.promise;
			return cancelOk;
		};
		const cancelling = session.cancelSteer("builder", "s1");
		const settled = cancelling.then(() => undefined, (e: Error) => e);
		await Promise.resolve();
		// Delivered while the cancel is still out; a second cancel is refused without asking the backend again.
		d.resolve(true);
		await expect(session.cancelSteer("builder", "s1")).rejects.toThrow("already being cancelled");
		await new Promise((r) => setTimeout(r, 0));
		expect(events.some((e) => e.type === "steer-delivered")).toBe(false);
		gate.resolve();
		const err = await settled;
		if (cancelOk) {
			expect(err).toBeUndefined();
			expect(events.filter((e) => e.type === "steer-cancelled")).toHaveLength(1);
			expect(events.some((e) => e.type === "steer-delivered" || e.type === "steer-undelivered")).toBe(false);
		} else {
			expect(err?.message).toContain("already sent");
			expect(events).toContainEqual({ type: "steer-delivered", role: "builder", ids: ["s1"] });
			expect(events.some((e) => e.type === "steer-cancelled")).toBe(false);
		}
		await session.stop();
		await running;
	}
});

test("a late delivered(false) after a successful cancel emits nothing", async () => {
	const { session, builder, events } = setup();
	builder.trackSteers = true;
	builder.cancelResult = true;
	builder.settleOnCancel = false;
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "tweak");
	await session.cancelSteer("builder", "s1");
	builder.steerDeliveries[0]!.resolve(false);
	await new Promise((r) => setTimeout(r, 0));
	expect(events.filter((e) => e.type === "steer-cancelled")).toHaveLength(1);
	expect(events.some((e) => e.type === "steer-undelivered")).toBe(false);
	await session.stop();
	await running;
});

test("send now on a stopped turn's queued steers starts a turn with them", async () => {
	const { session, builder } = setup();
	builder.canSteer = false;
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "use tabs");
	await session.stop();
	await running;
	await session.sendNow("builder");
	expect(builder.prompts).toEqual(["build", "Note from the user, sent while you were working:\nuse tabs"]);
});

test("questions are broadcast, answerable, dismissable, and dismissed on stop", async () => {
	const { session, builder, events } = setup();
	const got: unknown[] = [];
	const questions = [{ question: "Which db?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "" }, { label: "Other", description: "" }] }];
	const ask = async () => {
		got.push(await builder.opts!.askQuestion!(questions));
		return { text: "", stopReason: "end_turn" };
	};
	builder.replies = [ask, ask, ask];

	const first = session.chat("builder", "go");
	const req = events.find((e) => e.type === "question") as { id: string };
	expect(req).toMatchObject({ role: "builder", questions });
	expect(() => session.answerQuestion(req.id, [])).toThrow(/Expected 1 answer/);
	session.answerQuestion(req.id, [{ selected: ["Other"], other: "SQLite" }]);
	await first;
	expect(session.history().some((e) => e.type === "question-resolved" && e.id === req.id)).toBe(true);
	// The answers follow as a question-sourced user message (not a steer); a dismissal adds none.
	const hist = session.history();
	const at = hist.findIndex((e) => e.type === "question-resolved" && e.id === req.id);
	expect(noTs(hist[at + 1]!)).toEqual({ type: "user", role: "builder", text: "**DB**: SQLite", source: "question", id: req.id });

	const second = session.chat("builder", "again");
	session.answerQuestion((events.filter((e) => e.type === "question").at(-1) as { id: string }).id, undefined);
	await second;

	const third = session.chat("builder", "once more");
	await session.stop();
	await third;
	expect(got).toEqual([[{ selected: ["Other"], other: "SQLite" }], undefined, undefined]);
	expect(events.filter((e) => e.type === "question-resolved").length).toBe(3);
	expect(events.filter((e) => e.type === "user" && e.source === "question").length).toBe(1);
	expect(() => session.answerQuestion(req.id, undefined)).toThrow();
});

test("titles the session once from the first builder message, and clears it on /clear", async () => {
	const asked: string[] = [];
	const { session } = setup(undefined, async (text) => (asked.push(text), "Generated title"));
	await session.chat("simplifier", "not a task");
	await session.chat("builder", "build the thing");
	await session.chat("builder", "and more");
	await Bun.sleep(0);
	expect(asked).toEqual(["build the thing"]);
	expect(session.snapshot().title).toBe("Generated title");
	await session.chat("simplifier", "/clear");
	expect(session.snapshot().title).toBe("Generated title");
	await session.chat("builder", "/clear");
	expect(session.snapshot().title).toBeUndefined();
});

test("/clear drops the last loop task, so the sidebar doesn't fall back to it", async () => {
	const { session } = setup(undefined, async () => undefined);
	await session.startLoop("make it");
	expect(session.summary()).toMatchObject({ lastTask: "make it" });
	await session.startLoop("/clear");
	expect(session.summary().title).toBeUndefined();
	expect(session.summary().lastTask).toBeUndefined();
});

test("make() and btw() ask the factory for the suggest tool", async () => {
	const { session, created } = setup();
	await session.btw("builder", "q");
	expect(created.map((b) => !!b.opts?.suggestSessions)).toEqual([true, true, true]);
	await session.btwClose("builder");
});

test("btw answers on its own read-only backend without touching the main session", async () => {
	const { session, created, builder, events } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	const before = session.history().length;
	const btwEvents: unknown[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	await session.btw("builder", "what is X?");
	const side = created[2]!;
	expect(side.kind).toBe("claude");
	expect(side.getModel()).toBe("opus");
	expect(side.getEffort()).toBe("low");
	expect(side.opts).toMatchObject({ role: "builder", side: true });
	expect(await side.opts!.askPermission!({ tool: "Bash", summary: "rm" })).toBe(false);
	expect(side.prompts).toEqual(["what is X?"]);
	expect(btwEvents).toEqual([
		{ type: "btw", kind: "user", role: "builder", text: "what is X?" },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "text", text: "ok" } },
		{ type: "btw", kind: "end", role: "builder", stopReason: "end_turn" },
	]);
	// A follow-up reuses the side backend.
	await session.btw("builder", "and Y?");
	expect(side.prompts).toEqual(["what is X?", "and Y?"]);
	expect(created).toHaveLength(3);
	// The main agent kept working, unaware: no prompts, no new history, still busy on its turn.
	expect(builder.prompts).toEqual(["build"]);
	expect(session.history()).toHaveLength(before);
	expect(events.some((e: { type: string }) => e.type === "btw")).toBe(false);
	expect(session.snapshot().roles.builder!.turn).toBe(1);
	await session.stop();
	await running;
});

test("btwStop interrupts a busy side chat, ends it as cancelled and keeps the chat usable", async () => {
	const { session, created } = setup();
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	await session.btw("builder", "q");
	const side = created[2]!;
	side.replies = ["hang"];
	const pending = session.btw("builder", "slow");
	await session.btwStop("builder");
	await pending;
	expect(btwEvents.at(-1)).toEqual({ type: "btw", kind: "end", role: "builder", stopReason: "cancelled" });
	expect(side.closed).toBe(false);
	await session.btw("builder", "again");
	expect(created.length).toBe(3);
	expect(side.prompts).toEqual(["q", "slow", "again"]);
	// Nothing to stop when idle or when there is no chat.
	await session.btwStop("builder");
	await session.btwStop("simplifier");
});

test("btwClose disposes the side backend and drops its late output; reset and close do too", async () => {
	const { session, created } = setup();
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	await session.btw("simplifier", "q");
	const side = created[2]!;
	side.replies = ["hang"];
	const pending = session.btw("simplifier", "slow");
	await session.btwClose("simplifier");
	await pending;
	expect(side.closed).toBe(true);
	expect(btwEvents.at(-1)).toEqual({ type: "btw", kind: "closed", role: "simplifier" });
	// A new question opens a fresh side chat.
	await session.btw("simplifier", "again");
	const side2 = created[3]!;
	expect(side2.prompts).toEqual(["again"]);
	await session.reset();
	expect(side2.closed).toBe(true);
	await session.btw("builder", "b");
	await session.close();
	expect(created[4]!.closed).toBe(true);
});

test("btwHistory records each open chat's events, merging streamed deltas, until it closes", async () => {
	const { session, created } = setup();
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	expect(session.btwHistory()).toEqual([]);
	await session.btw("builder", "q1");
	created[2]!.replies = [
		async (_p, onEvent) => {
			onEvent({ type: "thinking", text: "hm" });
			onEvent({ type: "thinking", text: "m" });
			onEvent({ type: "text", text: "a" });
			onEvent({ type: "text", text: "b" });
			onEvent({ type: "text", text: "sub", parentId: "t1" });
			onEvent({ type: "narration", text: "n1" });
			onEvent({ type: "narration", text: "n2" });
			return { text: "ab", stopReason: "end_turn" };
		},
	];
	const emittedBefore = btwEvents.length;
	await session.btw("builder", "q2");
	expect(session.btwHistory()).toEqual([
		{ type: "btw", kind: "user", role: "builder", text: "q1" },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "text", text: "ok" } },
		{ type: "btw", kind: "end", role: "builder", stopReason: "end_turn" },
		{ type: "btw", kind: "user", role: "builder", text: "q2" },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "thinking", text: "hmm" } },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "text", text: "ab" } },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "text", text: "sub", parentId: "t1" } },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "narration", text: "n1" } },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "narration", text: "n2" } },
		{ type: "btw", kind: "end", role: "builder", stopReason: "end_turn" },
	]);
	// The events already emitted to listeners were not mutated by the merge.
	const emitted = btwEvents.slice(emittedBefore).filter((e) => e.kind === "agent");
	expect(emitted.map((e) => (e as { event: { text: string } }).event.text)).toEqual(["hm", "m", "a", "b", "sub", "n1", "n2"]);
	await session.btw("simplifier", "other");
	expect(session.btwHistory().at(-3)).toEqual({ type: "btw", kind: "user", role: "simplifier", text: "other" });
	await session.btwClose("builder");
	expect(session.btwHistory().every((e) => e.role === "simplifier")).toBe(true);
	await session.btwClose("simplifier");
	expect(session.btwHistory()).toEqual([]);
});

type Forkable = FakeBackend & { fork?: () => Promise<string | undefined> };

/** Makes the builder's fork() controllable: resolves or rejects when the test says so. */
function pendingFork(builder: Forkable) {
	let resolve!: (id: string | undefined) => void;
	let reject!: (e: Error) => void;
	builder.fork = () =>
		new Promise<string | undefined>((res, rej) => {
			resolve = res;
			reject = rej;
		});
	return { resolve: (id?: string) => resolve(id), reject: (e: Error) => reject(e) };
}

test("btw opens the side backend on the forked conversation", async () => {
	const { session, created, builder: b } = setup();
	const builder: Forkable = b;
	builder.fork = async () => "forked-id";
	await session.btw("builder", "q");
	expect(created).toHaveLength(3);
	expect(created[2]!.opts).toMatchObject({ side: true, resumeSessionId: "forked-id" });
});

test("a second btw during the fork is rejected and creates no second side backend", async () => {
	const { session, created, builder: b } = setup();
	const builder: Forkable = b;
	const fork = pendingFork(builder);
	const first = session.btw("builder", "one");
	await expect(session.btw("builder", "two")).rejects.toThrow("still answering");
	fork.resolve("f1");
	await first;
	expect(created).toHaveLength(3);
	expect(created[2]!.prompts).toEqual(["one"]);
	expect(created[2]!.opts?.resumeSessionId).toBe("f1");
});

test("btwClose during the fork cancels the btw; a later btw works", async () => {
	const { session, created, builder: b } = setup();
	const builder: Forkable = b;
	const fork = pendingFork(builder);
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	const first = session.btw("builder", "one");
	await session.btwClose("builder");
	fork.resolve("f1");
	await first;
	expect(created).toHaveLength(2);
	expect(btwEvents.some((e) => e.kind === "user" || e.kind === "agent")).toBe(false);
	builder.fork = async () => "f2";
	await session.btw("builder", "two");
	expect(created).toHaveLength(3);
	expect(created[2]!.prompts).toEqual(["two"]);
	expect(created[2]!.opts?.resumeSessionId).toBe("f2");
});

test("btwStop during the fork cancels the side chat like btwClose; a later btw works", async () => {
	const { session, created, builder: b } = setup();
	const builder: Forkable = b;
	const fork = pendingFork(builder);
	const btwEvents: BtwEvent[] = [];
	session.subscribeBtw((e) => btwEvents.push(e));
	const first = session.btw("builder", "one");
	await session.btwStop("builder");
	expect(btwEvents.at(-1)).toEqual({ type: "btw", kind: "closed", role: "builder" });
	fork.resolve("f1");
	await first;
	expect(created).toHaveLength(2);
	builder.fork = async () => "f2";
	await session.btw("builder", "two");
	expect(created).toHaveLength(3);
	expect(created[2]!.prompts).toEqual(["two"]);
});

test("a failing fork leaves no stuck side chat", async () => {
	const { session, created, builder: b } = setup();
	const builder: Forkable = b;
	const fork = pendingFork(builder);
	const first = session.btw("builder", "one");
	fork.reject(new Error("fork failed"));
	await expect(first).rejects.toThrow("fork failed");
	builder.fork = undefined;
	await session.btw("builder", "two");
	expect(created).toHaveLength(3);
	expect(created[2]!.prompts).toEqual(["two"]);
});

test("formatAnswers writes one line per question, header first, with the Other text in place", () => {
	const qs = [
		{ question: "Which db?", header: "DB", multiSelect: false, options: [] },
		{ question: "Which extras?", header: "", multiSelect: true, options: [] },
	];
	expect(formatAnswers(qs, [{ selected: ["Postgres"] }, { selected: ["Auth", "Other"], other: "billing" }])).toBe("**DB**: Postgres\n**Which extras?**: Auth, billing");
});

test("a role's own fallback chain applies to its configured model only; an explicit or picked model gets none", async () => {
	const created: FakeBackend[] = [];
	const make = (explicit?: boolean) =>
		new Session({
			create: (kind, o) => {
				const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
				created.push(b);
				return b;
			},
			parseSpec,
			cwd: "/tmp/x",
			roles: [
				{ id: "builder", spec: "claude:claude-mythos-5-2", fallbacks: ["claude-fable-5-2", "claude-opus-5-5"], explicit },
				{ id: "simplifier", spec: "agy:gemini" },
			],
			rounds: 2,
		});
	const session = make();
	expect(created[0]!.opts?.fallbackModels).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);
	expect(created[1]!.opts?.fallbackModels).toBeUndefined();
	// A model picked later (a new backend) gets no fallback chain, even the configured one.
	await session.setModel("builder", "agy:gemini");
	await session.setModel("builder", "claude:claude-mythos-5-2");
	expect(created.at(-1)!.opts?.fallbackModels).toEqual([]);
	await session.close();

	created.length = 0;
	const other = make(true);
	expect(created[0]!.opts?.fallbackModels).toEqual([]);
	await other.close();
});

test("listCommands asks the role's backend once, until the backend is replaced", async () => {
	const { session, created } = setup();
	const b = created.find((x) => x.role === "builder")!;
	b.commandList = [{ name: "simplify", description: "Review changed code" }];
	expect(await session.listCommands("builder")).toEqual(b.commandList);
	await session.listCommands("builder");
	expect(b.commandCalls).toBe(1);
	await session.setModel("builder", "agy:gemini-4-neon-high");
	const next = created.findLast((x) => x.role === "builder")!;
	expect(next).not.toBe(b);
	next.commandList = [{ name: "other", description: "d", argumentHint: "<x>" }];
	expect(await session.listCommands("builder")).toEqual(next.commandList);
});

test("a failed listCommands gives none and is not cached", async () => {
	const { session, created } = setup();
	const b = created.find((x) => x.role === "builder")!;
	let fail = true;
	b.listCommands = async () => {
		if (fail) throw new Error("no cli");
		return [{ name: "simplify", description: "d" }];
	};
	expect(await session.listCommands("builder")).toEqual([]);
	fail = false;
	expect(await session.listCommands("builder")).toEqual([{ name: "simplify", description: "d" }]);
});

test("listCommands is empty for a backend without any and rejects an unknown role", async () => {
	const { session, created } = setup();
	const b = created.find((x) => x.role === "builder")!;
	b.listCommands = undefined;
	expect(await session.listCommands("builder")).toEqual([]);
	await expect(session.listCommands("nobody" as any)).rejects.toThrow(/Unknown role/);
});

test("listModels offers agy even when no role runs it, so the builder can switch to it", async () => {
	const { session, created } = setup();
	await session.setModel("simplifier", "claude:sonnet");
	created.length = 0;
	expect(Object.keys(await session.listModels()).toSorted()).toEqual(["agy", "claude"]);
	expect(created.map((b) => [b.kind, b.closed])).toEqual([["agy", true]]);
	await session.setModel("builder", "agy:gemini-4-neon-high");
	expect(session.snapshot().roles.builder!.spec).toBe("agy:gemini-4-neon-high");
});

test("listModels probes only SessionOptions.kinds, and a factory that refuses a kind just leaves it out", async () => {
	const probed: [string, string][] = [];
	const make = (kinds?: BackendKind[]) =>
		new Session({
			create: (kind, o) => {
				if (o.side) {
					probed.push([kind, o.model]);
					if (kind === "agy") throw new Error("no agy here");
				}
				return new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			},
			parseSpec,
			cwd: "/tmp/x",
			roles: [{ id: "root", spec: "claude:opus" }],
			kinds,
		});
	expect(Object.keys(await make(["claude"]).listModels())).toEqual(["claude"]);
	expect(probed).toEqual([]);
	expect(Object.keys(await make().listModels())).toEqual(["claude"]);
	expect(probed).toEqual([["agy", "gemini-4-neon-medium"]]);
});

test("/after waits for the running turn, then goes as a plain turn of its own", async () => {
	const { session, simplifier, events } = setup();
	let finish!: () => void;
	simplifier.replies = [() => new Promise((r) => (finish = () => r({ text: "done", stopReason: "end_turn" }))), "ok"];
	const running = session.chat("simplifier", "review");
	await session.after("simplifier", "now write tests");
	expect(events.find((e) => e.type === "user" && e.source === "steer")).toMatchObject({ queued: true, after: true });
	expect(simplifier.prompts).toEqual(["review"]);
	finish();
	await running;
	expect(simplifier.prompts).toEqual(["review", "now write tests"]);
	expect(session.snapshot().busy).toBe(false);
});

test("/after waits for the whole loop, not the role's next loop prompt", async () => {
	const { session, builder, events } = setup();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	builder.replies = [async () => (await gate, { text: "built", stopReason: "end_turn" })];
	const loop = session.startLoop("make it");
	await session.after("builder", "then bump the version");
	release();
	await loop;
	expect(events.some((e) => e.type === "loop-end")).toBe(true);
	expect(builder.prompts.at(-1)).toBe("then bump the version");
	expect(builder.prompts.slice(0, -1).some((p) => p.includes("then bump the version"))).toBe(false);
});

test("/after on a stopped turn waits for the next prompt; it can be cancelled", async () => {
	const { session, simplifier, events } = setup();
	simplifier.replies = ["hang", "ok"];
	const running = session.chat("simplifier", "review");
	await session.after("simplifier", "later");
	await session.stop();
	await running;
	expect(simplifier.prompts).toEqual(["review"]);
	const id = (events.find((e) => e.type === "user" && e.source === "steer") as { id: string }).id;
	await session.cancelSteer("simplifier", id);
	await session.chat("simplifier", "hi");
	expect(simplifier.prompts).toEqual(["review", "hi"]);
});

function hangingBuilder(builder: { replies: unknown[] }) {
	let finish!: () => void;
	builder.replies = [() => new Promise((r) => (finish = () => r({ text: "built", stopReason: "end_turn" })))];
	return () => finish();
}

/** Counts the builder's overlapping send() calls (a backend takes one at a time). */
function trackSends(b: { send: (...a: never[]) => Promise<unknown> }) {
	const t = { inflight: 0, max: 0 };
	const orig = b.send.bind(b) as (...a: unknown[]) => Promise<unknown>;
	(b as { send: unknown }).send = async (...a: unknown[]) => {
		t.max = Math.max(t.max, ++t.inflight);
		try {
			return await orig(...a);
		} finally {
			t.inflight--;
		}
	};
	return t;
}

const tick = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

test("/review during a builder chat turn starts the reviewer at once and the apply waits for the turn", async () => {
	const { session, builder, simplifier, events } = setup();
	const sends = trackSends(builder);
	const finish = hangingBuilder(builder);
	const running = session.chat("builder", "add a parser");
	simplifier.replies = ["rename the foo", "NO_SUGGESTIONS"];
	builder.replies.push("applied", "done");
	const review = session.startReview();
	await tick();
	// The reviewer has its prompt; the builder has only the chat turn.
	expect(simplifier.prompts.length).toBe(1);
	expect(builder.prompts.length).toBe(1);
	expect(events.some((e) => e.type === "info" && /Waiting for the builder's turn/.test(e.text))).toBe(true);
	expect(session.snapshot().loop).toBe(true);
	finish();
	await running;
	await review;
	expect(builder.prompts.length).toBeGreaterThan(1);
	expect(builder.prompts[1]).toContain("rename the foo");
	expect(sends.max).toBe(1);
	expect(events.some((e) => e.type === "loop-end")).toBe(true);
	expect(session.snapshot().busy).toBe(false);
});

test("/review beside a builder chat turn with no suggestions delivers only after that turn ends", async () => {
	const { session, builder, simplifier, events } = setup();
	const finish = hangingBuilder(builder);
	const sends = trackSends(builder);
	const running = session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS"];
	builder.replies.push("delivered");
	const review = session.startReview();
	for (let i = 0; i < 10; i++) await tick();
	expect(builder.prompts.length).toBe(1);
	expect(events.some((e) => e.type === "info" && /before it delivers/.test(e.text))).toBe(true);
	finish();
	await running;
	await review;
	expect(builder.prompts.length).toBe(2);
	expect(sends.max).toBe(1);
	expect(session.snapshot().busy).toBe(false);
});

test("stopping while the delivery waits for the builder's chat turn starts no delivery", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS"];
	const review = session.startReview();
	for (let i = 0; i < 10; i++) await tick();
	await session.stop();
	await running;
	await review;
	expect(builder.prompts.length).toBe(1);
	expect(session.snapshot().busy).toBe(false);
});

test("/review beside a builder chat turn keeps its focus", async () => {
	const { session, builder, simplifier, events } = setup();
	const finish = hangingBuilder(builder);
	const running = session.chat("builder", "add a parser");
	simplifier.replies = ["NO_SUGGESTIONS"];
	builder.replies.push("done");
	const review = session.startReview("  check auth ");
	await tick();
	expect(simplifier.prompts[0]).toContain("check auth");
	expect(events).toContainEqual({ type: "user", role: "simplifier", text: "check auth", source: "review" });
	finish();
	await running;
	await review;
});

test("the builder's chat turn stopped on its own during the parallel review stays continuable", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "add a parser");
	let finishSimp!: () => void;
	simplifier.replies = [() => new Promise((r) => (finishSimp = () => r({ text: "NO_SUGGESTIONS", stopReason: "end_turn" })))];
	const review = session.startReview();
	await tick();
	// Interrupt only the builder's chat turn (not the whole session).
	await builder.interrupt();
	await running;
	const end = events.find((e) => e.type === "turn-end" && e.role === "builder");
	expect(end).toMatchObject({ stopReason: "cancelled", canContinue: true });
	finishSimp();
	builder.replies.push("done");
	await review;
	expect(session.snapshot().busy).toBe(false);
});

test("stop during the parallel phase stops the reviewer and the builder's turn and leaves nothing busy", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["hang"];
	simplifier.replies = ["hang"];
	const running = session.chat("builder", "add a parser");
	const review = session.startReview();
	await tick();
	await session.stop();
	await running;
	await review;
	expect(session.snapshot().busy).toBe(false);
	expect(session.snapshot().roles.builder?.turn).toBeUndefined();
	expect(session.snapshot().roles.simplifier?.turn).toBeUndefined();
	expect(events.some((e) => e.type === "loop-end")).toBe(true);
	// The loop never sent its apply step to the builder.
	expect(builder.prompts.length).toBe(1);
});

test("stop while the apply step waits for the builder's turn begins no loop turn", async () => {
	const { session, builder, simplifier } = setup();
	const finish = hangingBuilder(builder);
	const running = session.chat("builder", "add a parser");
	simplifier.replies = ["rename the foo"];
	const review = session.startReview();
	await tick();
	expect(simplifier.prompts.length).toBe(1);
	await session.stop();
	finish();
	await running;
	await review;
	expect(builder.prompts.length).toBe(1);
	expect(session.snapshot().busy).toBe(false);
});

test("/review is refused beside a simplifier-only turn, a busy simplifier beside the builder, and with zero rounds", async () => {
	const { session, builder, simplifier } = setup();
	simplifier.replies = ["hang"];
	const side = session.chat("simplifier", "x");
	await expect(session.startReview()).rejects.toThrow(/Wait for the running turn/);
	builder.replies = ["hang"];
	const running = session.chat("builder", "y");
	await expect(session.startReview()).rejects.toThrow(/Wait for the running turn/);
	await session.stop();
	await side;
	await running;
	session.setRounds(0);
	builder.replies = ["hang"];
	const running2 = session.chat("builder", "y");
	await expect(session.startReview()).rejects.toThrow(/rounds is set to 0/);
	await session.stop();
	await running2;
});

test("/review during the loop's build starts the review at once; the apply uses its findings after the build", async () => {
	const { session, builder, simplifier, events } = setup();
	const bs = trackSends(builder);
	const ss = trackSends(simplifier);
	const finish = hangingBuilder(builder);
	builder.replies.push("applied", "done");
	simplifier.replies = ["rename the foo", "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview("check auth");
	await tick();
	expect(simplifier.prompts.length).toBe(1);
	expect(simplifier.prompts[0]).toContain("check auth");
	expect(builder.prompts.length).toBe(1);
	expect(events).toContainEqual({ type: "user", role: "simplifier", text: "check auth", source: "review" });
	// A second one has nothing left to start: bare is refused, a prompt is added for the next rounds.
	await expect(session.startReview()).rejects.toThrow(/already started/);
	await session.startReview("and logging");
	finish();
	await loop;
	expect(builder.prompts[1]).toContain("rename the foo");
	expect(simplifier.prompts.length).toBe(2);
	expect(simplifier.prompts[1]).toContain("check auth\n\nand logging");
	expect(bs.max).toBe(1);
	expect(ss.max).toBe(1);
	expect(session.snapshot().busy).toBe(false);
});

test("/review <prompt> while the early review is still running adds instructions for the next rounds", async () => {
	const { session, builder, simplifier } = setup();
	const finish = hangingBuilder(builder);
	builder.replies.push("applied", "done");
	let finishReview!: () => void;
	simplifier.replies = [() => new Promise((r) => (finishReview = () => r({ text: "rename the foo", stopReason: "end_turn" }))), "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	expect(simplifier.prompts.length).toBe(1);
	await expect(session.startReview()).rejects.toThrow(/already started/);
	await session.startReview("and logging");
	finishReview();
	finish();
	await loop;
	expect(builder.prompts[1]).toContain("rename the foo");
	expect(simplifier.prompts[1]).toContain("and logging");
	expect(session.snapshot().busy).toBe(false);
});

test("an early review with no suggestions falls back to the normal round-1 review after the build", async () => {
	const { session, builder, simplifier } = setup();
	const finish = hangingBuilder(builder);
	builder.replies.push("applied", "done");
	simplifier.replies = ["NO_SUGGESTIONS", "fix x", "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	expect(simplifier.prompts.length).toBe(1);
	finish();
	await loop;
	expect(simplifier.prompts.length).toBe(3);
	expect(simplifier.prompts[1]).toContain("built");
	expect(builder.prompts[1]).toContain("fix x");
});

test("an early review that fails falls back to the normal round-1 review", async () => {
	const { session, builder, simplifier } = setup();
	const finish = hangingBuilder(builder);
	builder.replies.push("applied", "done");
	simplifier.replies = [{ text: "", stopReason: "error", error: "boom" }, "fix x", "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	finish();
	await loop;
	expect(simplifier.prompts.length).toBe(3);
	expect(builder.prompts[1]).toContain("fix x");
});

test("stop during the loop's parallel build and early review stops both and leaves nothing busy", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["hang"];
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	expect(session.snapshot().roles.simplifier?.turn).toBeDefined();
	await session.stop();
	await loop;
	expect(session.snapshot().busy).toBe(false);
	expect(session.snapshot().roles.builder?.turn).toBeUndefined();
	expect(session.snapshot().roles.simplifier?.turn).toBeUndefined();
	expect(events.some((e) => e.type === "loop-end" && e.stopped === "cancelled")).toBe(true);
	expect(builder.prompts.length).toBe(1);
});

test("/review <prompt> during the review rounds reaches the next review; bare /review is refused there", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["built", "applied", "done"];
	let during: unknown;
	simplifier.replies = [
		async () => {
			during = await session.startReview().catch((e) => e);
			await session.startReview("  check auth ");
			return { text: "fix x", stopReason: "end_turn" };
		},
		"NO_SUGGESTIONS",
	];
	await session.startLoop("make it");
	expect((during as Error).message).toMatch(/already reviewing/);
	expect(simplifier.prompts[0]).not.toContain("check auth");
	expect(simplifier.prompts[1]).toContain("check auth");
	expect(events).toContainEqual({ type: "user", role: "simplifier", text: "check auth", source: "review" });
});

/** A builder reply that hangs until the returned function is called. */
function hang(text: string) {
	let release!: () => void;
	const reply = () => new Promise<{ text: string; stopReason: "end_turn" }>((r) => (release = () => r({ text, stopReason: "end_turn" })));
	return { reply, release: () => release() };
}

test("/review during apply 1 reviews beside it; apply 2 uses the findings and round 2's review is skipped", async () => {
	const { session, builder, simplifier } = setup();
	const apply = hang("applied");
	builder.replies = ["built", apply.reply, "applied again", "delivered"];
	simplifier.replies = ["fix a", "fix b"];
	const loop = session.startLoop("make it");
	await tick();
	expect(builder.prompts.length).toBe(2);
	await session.startReview();
	await tick();
	expect(simplifier.prompts.length).toBe(2);
	expect(simplifier.prompts[1]).toContain("still applying");
	await expect(session.startReview()).rejects.toThrow(/already started/);
	apply.release();
	await loop;
	expect(simplifier.prompts.length).toBe(2);
	expect(builder.prompts[2]).toContain("fix b");
	expect(session.snapshot().busy).toBe(false);
});

test("/review in the last round's apply step is not offered: bare is refused, a prompt only adds instructions", async () => {
	const { session, builder, simplifier } = setup();
	const apply = hang("applied");
	builder.replies = ["built", "applied", apply.reply];
	simplifier.replies = ["fix a", "fix b"];
	const loop = session.startLoop("make it");
	await tick();
	expect(builder.prompts.length).toBe(3);
	await expect(session.startReview()).rejects.toThrow(/not due/);
	await session.startReview("only logging");
	await tick();
	expect(simplifier.prompts.length).toBe(2);
	apply.release();
	await loop;
	expect(simplifier.prompts.length).toBe(2);
});

test("an early review with no suggestions during apply falls back to the normal next review", async () => {
	const { session, builder, simplifier } = setup();
	const apply = hang("applied");
	builder.replies = ["built", apply.reply, "applied again"];
	simplifier.replies = ["fix a", "NO_SUGGESTIONS", "fix c"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	apply.release();
	await loop;
	expect(simplifier.prompts.length).toBe(3);
	expect(builder.prompts[2]).toContain("fix c");
});

test("stopping the apply step drops the early review and resumes at that apply", async () => {
	const { session, builder, simplifier, events } = setup();
	builder.replies = ["built", "hang"];
	simplifier.replies = ["fix a", "hang"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	expect(session.snapshot().roles.simplifier?.turn).toBeDefined();
	await session.stop();
	await loop;
	expect(session.snapshot().busy).toBe(false);
	expect(session.snapshot().roles.simplifier?.turn).toBeUndefined();
	expect(events.some((e) => e.type === "loop-end" && e.stopped === "cancelled")).toBe(true);
	expect(builder.prompts.length).toBe(2);
	builder.replies.push("applied");
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.continueLoop();
	expect(builder.prompts[2]).toContain("fix a");
});

test("stopping while the early review runs after apply ended resumes at the next review", async () => {
	const { session, builder, simplifier } = setup();
	const apply = hang("applied");
	builder.replies = ["built", apply.reply, "applied again"];
	simplifier.replies = ["fix a", "hang"];
	const loop = session.startLoop("make it");
	await tick();
	await session.startReview();
	await tick();
	apply.release();
	await tick();
	expect(session.snapshot().roles.simplifier?.turn).toBeDefined();
	await session.stop();
	await loop;
	expect(session.snapshot().busy).toBe(false);
	expect(builder.prompts.length).toBe(2);
	builder.replies.push("applied again");
	simplifier.replies = ["fix z", "NO_SUGGESTIONS"];
	await session.continueLoop();
	expect(simplifier.prompts.length).toBe(3);
	expect(simplifier.prompts[2]).toContain("applied");
	expect(simplifier.prompts[2]).not.toContain("still applying");
	expect(builder.prompts[2]).toContain("fix z");
});

test("/review is refused during delivery and, in a loop, with zero rounds", async () => {
	const { session, builder, simplifier } = setup();
	let during: unknown;
	builder.replies = ["built", async () => ((during = await session.startReview("x").catch((e) => e)), { text: "ok", stopReason: "end_turn" })];
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("make it");
	expect((during as Error).message).toMatch(/delivering/);
	const finish = hangingBuilder(builder);
	const loop = session.startLoop("again");
	await tick();
	session.setRounds(0);
	await expect(session.startReview("x")).rejects.toThrow(/rounds is set to 0/);
	builder.replies.push("done");
	simplifier.replies = ["NO_SUGGESTIONS"];
	finish();
	await loop;
});

test("/ship does not need review rounds", async () => {
	const { session, builder } = setup();
	session.setRounds(0);
	builder.replies = ["shipped"];
	await session.ship();
	expect(builder.prompts.length).toBe(1);
});

test("/after with nothing running is a normal chat message", async () => {
	const { session, simplifier } = setup();
	await session.after("simplifier", "hello");
	expect(simplifier.prompts).toEqual(["hello"]);
});

test("setImplementer updates the primary's implementers, validates and tells the page", () => {
	const { session, builder, simplifier, events } = setup();
	expect(session.snapshot().implementer).toEqual({ model: "sonnet", effort: "medium" });
	expect(builder.implementer).toEqual({ model: "sonnet", effort: "medium" });
	session.setImplementer({ effort: "high" });
	expect(session.snapshot().implementer).toEqual({ model: "sonnet", effort: "high" });
	session.setImplementer({ model: "opus" });
	expect(session.snapshot().implementer).toEqual({ model: "opus", effort: "high" });
	expect(builder.implementer).toEqual({ model: "opus", effort: "high" });
	expect(simplifier.implementer).toBeUndefined();
	expect(events).toContainEqual({ type: "info", role: "builder", text: "Implementers set to opus · high.", setting: "implementer" });
	expect(() => session.setImplementer({ model: "not a model" })).toThrow(/Implementer model/);
	expect(() => session.setImplementer({ model: "sonet" })).toThrow(/Implementer model/);
	expect(() => session.setImplementer({ model: undefined, effort: "low" })).not.toThrow();
	session.setImplementer({ effort: "high" });
	expect(() => session.setImplementer({ effort: "huge" as never })).toThrow(/Unknown effort/);
	expect(session.snapshot().implementer).toEqual({ model: "opus", effort: "high" });
});

test("setImplementer is allowed mid-turn and a new session starts from its option", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const p = session.chat("builder", "go");
	await Bun.sleep(5);
	session.setImplementer({ model: "haiku" });
	expect(builder.implementer?.model).toBe("haiku");
	await session.stop();
	await p;
	const seen: FakeBackend[] = [];
	const s2 = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			seen.push(b);
			return b;
		},
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		implementer: { model: "fable", effort: "max" },
	});
	expect(seen[0]!.implementer).toEqual({ model: "fable", effort: "max" });
	expect(seen[1]!.opts?.implementer).toBeUndefined();
	expect((await s2.forkSource()).implementer).toEqual({ model: "fable", effort: "max" });
	// Switching the builder to agy drops the implementers from the state and rejects changes.
	await s2.setModel("builder", "agy:gemini");
	expect(s2.snapshot().implementer).toBeUndefined();
	expect(() => s2.setImplementer({ effort: "low" })).toThrow(/no implementer/);
	// Switching back to Claude carries the settings.
	await s2.setModel("builder", "claude:opus");
	expect(s2.snapshot().implementer).toEqual({ model: "fable", effort: "max" });
	expect(seen.at(-1)!.implementer).toEqual({ model: "fable", effort: "max" });
});

test("a hidden chat message reaches the backend, is marked hidden and never titles the session", async () => {
	const asked: string[] = [];
	const { session, builder, events } = setup(undefined, async (text) => (asked.push(text), "Generated title"));
	await session.chat("builder", "do it for me", undefined, { hidden: true });
	await Bun.sleep(0);
	expect(builder.prompts).toEqual(["do it for me"]);
	expect(events.find((e) => e.type === "user")).toEqual({ type: "user", role: "builder", text: "do it for me", source: "chat", hidden: true });
	expect(asked).toEqual([]);
	await session.chat("builder", "the real task");
	await Bun.sleep(0);
	expect(asked).toEqual(["the real task"]);
	const users = events.filter((e) => e.type === "user");
	expect("hidden" in users[1]!).toBe(false);
});

test("a hidden /after is a hidden chat when idle, and a hidden queued steer when the role is busy", async () => {
	const { session, simplifier, events } = setup();
	await session.after("simplifier", "quiet", undefined, undefined, { hidden: true });
	expect(simplifier.prompts).toEqual(["quiet"]);
	expect(events.find((e) => e.type === "user")).toMatchObject({ source: "chat", text: "quiet", hidden: true });
	let finish!: () => void;
	simplifier.replies = [() => new Promise((r) => (finish = () => r({ text: "done", stopReason: "end_turn" }))), "ok"];
	const running = session.chat("simplifier", "review");
	await session.after("simplifier", "later quietly", undefined, undefined, { hidden: true });
	await session.after("simplifier", "later loudly");
	const steers = events.filter((e) => e.type === "user" && e.source === "steer");
	expect(steers[0]).toMatchObject({ queued: true, after: true, hidden: true, text: "later quietly" });
	expect("hidden" in steers[1]!).toBe(false);
	finish();
	await running;
	expect(simplifier.prompts.at(-1)).toBe("later quietly\n\nlater loudly");
});

test("/clear hands the cleared role's events to onArchive before the backend resets; other roles stay", async () => {
	const archived: { role: string; events: SessionEvent[]; resets: number }[] = [];
	let builder!: FakeBackend;
	const s = setup(undefined, undefined, (a) => archived.push({ ...a, resets: builder.resets }));
	builder = s.builder;
	await s.session.chat("builder", "hi");
	await s.session.chat("simplifier", "hey");
	await s.session.chat("builder", "/clear");
	expect(archived.length).toBe(1);
	expect(archived[0]!.role).toBe("builder");
	expect(archived[0]!.resets).toBe(0);
	expect(archived[0]!.events.every((e) => "role" in e && e.role === "builder")).toBe(true);
	expect(archived[0]!.events.some((e) => e.type === "user" && e.text === "hi")).toBe(true);
	expect(s.session.history().some((e) => e.type === "user" && e.text === "hey")).toBe(true);
});

test("/clear-all archives each pane, skips empty ones, and survives a throwing callback", async () => {
	const roles: string[] = [];
	const s = setup(undefined, undefined, (a) => {
		roles.push(a.role);
		throw new Error("disk full");
	});
	await s.session.chat("builder", "hi");
	await s.session.chat("builder", "/clear-all");
	expect(roles).toEqual(["builder"]);
	expect([s.builder.resets, s.simplifier.resets]).toEqual([1, 1]);
	const s2 = setup(undefined, undefined, (a) => roles.push(a.role));
	await s2.session.chat("builder", "a");
	await s2.session.chat("simplifier", "b");
	roles.length = 0;
	await s2.session.chat("simplifier", "/clear-all");
	expect(roles.toSorted()).toEqual(["builder", "simplifier"]);
});

test("emitted events carry ts and merged deltas keep the first one", async () => {
	const { session, builder } = setup();
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	builder.replies = [
		async (_p, onEvent) => {
			onEvent({ type: "text", text: "a" });
			await Bun.sleep(5);
			onEvent({ type: "text", text: "b" });
			return { text: "ab", stopReason: "end_turn" };
		},
	];
	await session.chat("builder", "hi");
	expect(events.filter((e) => e.type !== "state").every((e) => typeof e.ts === "number")).toBe(true);
	const live = events.filter((e) => e.type === "agent");
	expect(live[1]!.ts).toBeGreaterThan(live[0]!.ts!);
	const merged = session.history().filter((e) => e.type === "agent");
	expect(merged.length).toBe(1);
	expect(merged[0]!.ts).toBe(live[0]!.ts);
});


test("/clear archives only the conversation: a repeat clear archives nothing, and no stale markers leak in", async () => {
	const archived: { role: string; events: SessionEvent[] }[] = [];
	const s = setup(undefined, undefined, (a) => archived.push(a));
	await s.session.chat("builder", "one");
	await s.session.chat("builder", "/clear");
	await s.session.chat("builder", "/clear");
	expect(archived.length).toBe(1);
	await s.session.chat("builder", "two");
	await s.session.chat("builder", "/clear");
	expect(archived.length).toBe(2);
	const second = archived[1]!.events;
	expect(second.some((e) => e.type === "user" && e.text === "two")).toBe(true);
	expect(second.some((e) => e.type === "cleared" || (e.type === "info" && e.text === "Started a fresh conversation."))).toBe(false);
});

test("/clear in the simplifier's composer works between its loop turns; the next review gets the task again", async () => {
	const { session, builder, simplifier, events } = setup();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	builder.replies = ["built", () => gate.then(() => ({ text: "applied", stopReason: "end_turn" }))];
	simplifier.replies = ["1. a.ts: inline foo.", "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	while (builder.prompts.length < 2) await new Promise((r) => setTimeout(r, 5));
	// /clear-all stays refused during a loop.
	await expect(session.chat("builder", "/clear-all")).rejects.toThrow(/loop is running/);
	await session.chat("simplifier", "/clear");
	expect(simplifier.resets).toBe(1);
	expect(events.some((e) => e.type === "cleared" && e.role === "simplifier")).toBe(true);
	release();
	await loop;
	expect(simplifier.prompts).toHaveLength(2);
	expect(simplifier.prompts[1]).toContain("make it");
});

test("/clear is refused while the simplifier's loop turn runs", async () => {
	const { session, simplifier } = setup();
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (simplifier.prompts.length < 1) await new Promise((r) => setTimeout(r, 5));
	await expect(session.chat("simplifier", "/clear")).rejects.toThrow(/busy/);
	await session.stop();
	await loop;
});

/** A loop stopped in the builder's apply turn, with a slow simplifier reset started meanwhile. */
async function slowReset() {
	const s = setup();
	let releaseBuilder!: () => void;
	let releaseReset!: () => void;
	const builderGate = new Promise<void>((r) => (releaseBuilder = r));
	s.simplifier.resetGate = new Promise<void>((r) => (releaseReset = r));
	s.builder.replies = ["built", () => builderGate.then(() => ({ text: "applied", stopReason: "end_turn" }))];
	s.simplifier.replies = ["1. a.ts: inline foo.", "NO_SUGGESTIONS"];
	const loop = s.session.startLoop("make it");
	while (s.builder.prompts.length < 2) await new Promise((r) => setTimeout(r, 5));
	const clearing = s.session.chat("simplifier", "/clear");
	while (s.simplifier.resets < 1) await new Promise((r) => setTimeout(r, 5));
	return { ...s, loop, clearing, releaseBuilder, releaseReset };
}

test("a slow simplifier reset delays the next review, and a second /clear, a steer or a model switch meanwhile are refused", async () => {
	const { session, simplifier, loop, clearing, releaseBuilder, releaseReset } = await slowReset();
	await expect(session.chat("simplifier", "/clear")).rejects.toThrow(/simplifier is busy/);
	await expect(session.steer("simplifier", "hint")).rejects.toThrow(/simplifier is busy/);
	await expect(session.after("simplifier", "hint")).rejects.toThrow(/simplifier is busy/);
	await expect(session.setModel("simplifier", "agy:other")).rejects.toThrow(/simplifier is busy/);
	releaseBuilder();
	await new Promise((r) => setTimeout(r, 40));
	expect(simplifier.prompts).toHaveLength(1);
	releaseReset();
	await clearing;
	await loop;
	expect(simplifier.prompts).toHaveLength(2);
	expect(simplifier.prompts[1]).toContain("make it");
});

test("stop() while the loop waits for a simplifier reset starts no turn; Continue loop re-sends the full first-round prompt", async () => {
	const { session, simplifier, events, loop, clearing, releaseBuilder, releaseReset } = await slowReset();
	releaseBuilder();
	await new Promise((r) => setTimeout(r, 40));
	await session.stop();
	releaseReset();
	await clearing;
	await loop;
	const cleared = events.findIndex((e) => e.type === "cleared" && e.role === "simplifier");
	expect(cleared).toBeGreaterThanOrEqual(0);
	expect(events.slice(cleared).some((e) => e.type === "turn-start" && e.role === "simplifier")).toBe(false);
	expect(simplifier.prompts).toHaveLength(1);
	await session.continueLoop();
	expect(simplifier.prompts).toHaveLength(2);
	expect(simplifier.prompts[1]).toContain("make it");
});

test("switching the simplifier to another backend kind between its loop turns gives the next review the task again", async () => {
	const { session, builder, simplifier, created } = setup();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	builder.replies = ["built", () => gate.then(() => ({ text: "applied", stopReason: "end_turn" }))];
	simplifier.replies = ["1. a.ts: inline foo."];
	const loop = session.startLoop("make it");
	while (builder.prompts.length < 2) await new Promise((r) => setTimeout(r, 5));
	await session.setModel("simplifier", "claude:opus");
	const fresh = created[created.length - 1]!;
	expect(fresh).not.toBe(simplifier);
	fresh.replies = ["NO_SUGGESTIONS"];
	release();
	await loop;
	expect(fresh.prompts).toHaveLength(1);
	expect(fresh.prompts[0]).toContain("make it");
});

test("/clear-all from the simplifier's composer is refused while a loop runs", async () => {
	const { session, builder, simplifier } = setup();
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (simplifier.prompts.length < 1) await new Promise((r) => setTimeout(r, 5));
	await expect(session.chat("simplifier", "/clear-all")).rejects.toThrow(/loop is running/);
	await expect(session.chat("simplifier", "/ca")).rejects.toThrow(/loop is running/);
	expect(builder.resets + simplifier.resets).toBe(0);
	await session.stop();
	await loop;
});

test("a loop can't start while a reset is in flight", async () => {
	const { session, builder } = setup();
	let release!: () => void;
	builder.resetGate = new Promise<void>((r) => (release = r));
	const clearing = session.chat("builder", "/clear");
	expect(session.busy).toBe(true);
	await expect(session.startLoop("make it")).rejects.toThrow(/Wait for the running turn/);
	release();
	await clearing;
	expect(session.busy).toBe(false);
	expect(builder.prompts).toHaveLength(0);
});

test("a simplifier reset still in flight when the loop ends gets no /after turn", async () => {
	const { session, builder, simplifier } = setup();
	let releaseFinish!: () => void;
	let releaseReset!: () => void;
	const finishGate = new Promise<void>((r) => (releaseFinish = r));
	builder.replies = ["built", "applied", () => finishGate.then(() => ({ text: "committed", stopReason: "end_turn" }))];
	simplifier.replies = ["1. a.ts: inline foo.", "NO_SUGGESTIONS", "should not run"];
	const loop = session.startLoop("make it");
	await session.after("simplifier", "later");
	while (builder.prompts.length < 3) await new Promise((r) => setTimeout(r, 5));
	simplifier.resetGate = new Promise<void>((r) => (releaseReset = r));
	const clearing = session.chat("simplifier", "/clear");
	releaseFinish();
	await loop;
	expect(simplifier.prompts).toHaveLength(2);
	releaseReset();
	await clearing;
	await new Promise((r) => setTimeout(r, 20));
	expect(simplifier.prompts).toHaveLength(2);
});

test("a backend made for a model picked on the page gets an explicit empty fallback chain", async () => {
	const { session, created } = setup();
	await session.setModel("builder", "agy:gemini-pro");
	expect(created[created.length - 1]!.opts?.fallbackModels).toEqual([]);
	expect(created[0]!.opts?.fallbackModels).toBeUndefined();
});

test("a backend that changed its own model drops the old usage reading after the turn", async () => {
	const { session, builder } = setup();
	const u = { windows: [], fetchedAt: 0 } as unknown as import("@get-ouroboros/ouroboros-protocol/usage").Usage;
	builder.usageValue = u;
	session.startUsagePolling(1e9);
	await new Promise((r) => setTimeout(r, 10));
	expect(session.snapshot().roles.builder!.usage).toBeDefined();
	builder.usageValue = undefined;
	builder.replies = [async () => (builder.hop("other"), { text: "ok", stopReason: "end_turn" })];
	await session.chat("builder", "go");
	await new Promise((r) => setTimeout(r, 10));
	expect(session.snapshot().roles.builder!.usage).toBeUndefined();
	session.stopUsagePolling();
});

test("a hop to a new conversation mid-turn gives the simplifier's next review the task again; the interrupted state is kept", async () => {
	const { session, builder, simplifier } = setup();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	builder.replies = ["built", () => gate.then(() => ({ text: "applied", stopReason: "end_turn" }))];
	simplifier.replies = ["1. a.ts: inline foo.", "NO_SUGGESTIONS"];
	const loop = session.startLoop("make it");
	while (builder.prompts.length < 2) await new Promise((r) => setTimeout(r, 5));
	simplifier.hop("other", true);
	release();
	await loop;
	expect(simplifier.prompts).toHaveLength(2);
	expect(simplifier.prompts[1]).toContain("make it");
});

test("setModel on the same kind that starts a new conversation does the new-backend cleanup", async () => {
	const { session, builder, events } = setup();
	builder.replies = [{ text: "stopped", stopReason: "cancelled" }];
	await session.chat("builder", "go");
	expect(session.snapshot().roles.builder!.canContinue).toBe(true);
	builder.newConversationOnSetModel = true;
	await session.setModel("builder", "claude:sonnet");
	expect(session.snapshot().roles.builder!.canContinue).toBeUndefined();
	expect(events.some((e) => e.type === "info" && /Model set to claude:sonnet\..*conversation was lost/.test(e.text))).toBe(true);
	builder.newConversationOnSetModel = false;
	await session.setModel("builder", "claude:opus");
	expect(events.filter((e) => e.type === "info" && /conversation was lost/.test(e.text))).toHaveLength(1);
});
