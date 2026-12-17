import { expect, test } from "bun:test";
import { Session, type SessionOptions } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

function setup(o: Partial<SessionOptions>) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, b) => {
			const f = new FakeBackend(kind, b.role, b.model, b.effort, [], b);
			created.push(f);
			return f;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		...o,
	});
	return { session, created };
}

const rejects = async (p: Promise<unknown>, re: RegExp) => {
	try {
		await p;
	} catch (e) {
		expect((e as Error).message).toMatch(re);
		return;
	}
	throw new Error("did not throw");
};

test("a fixed model refuses setModel, a resend's spec and the implementers; state reports it", async () => {
	const { session, created } = setup({ roles: [{ id: "root", label: "Root", spec: "claude:opus", effort: "high", fixed: { model: true } }] });
	expect(session.snapshot().roles.root!.fixed).toEqual({ model: true });
	await rejects(session.setModel("root", "claude:sonnet"), /Root's model is fixed/);
	await rejects(session.chat("root", "hi", undefined, { spec: "claude:sonnet" }), /model is fixed/);
	expect(() => session.setImplementer({ model: "haiku" })).toThrow(/model is fixed/);
	expect(created[0]!.prompts).toEqual([]);
	// The effort is free, and the same spec is no change.
	await session.setEffort("root", "low");
	await session.chat("root", "hi", undefined, { spec: "claude:opus" });
});

test("a fixed effort refuses setEffort and a changed effort in chat, with its own reason", async () => {
	const { session } = setup({ roles: [{ id: "root", spec: "claude:opus", effort: "high", fixed: { effort: true, reason: "Set by your plan." } }] });
	await rejects(session.setEffort("root", "low"), /Set by your plan/);
	await rejects(session.chat("root", "hi", undefined, { effort: "low" }), /Set by your plan/);
	await session.setModel("root", "claude:sonnet");
	expect(session.snapshot().roles.root!.fixed).toEqual({ effort: true, reason: "Set by your plan." });
});

test("features.questions/suggestions off leave those tools out of every backend", async () => {
	const on = setup({ roles: [{ id: "root", spec: "claude:opus" }] });
	expect(on.created[0]!.opts?.outstandingQuestions).toBeDefined();
	expect(on.created[0]!.opts?.suggestSessions).toBeTruthy();
	const off = setup({ roles: [{ id: "root", spec: "claude:opus" }], features: { questions: false, suggestions: false } });
	expect(off.created[0]!.opts?.outstandingQuestions).toBeUndefined();
	expect(off.created[0]!.opts?.suggestSessions).toBeUndefined();
	await off.session.btw("root", "q");
	const side = off.created[1];
	expect(side).toBeDefined();
	expect(side!.opts?.suggestSessions).toBeUndefined();
});

test("features.research off drops research from options, state, fork and setResearch", async () => {
	const { session, created } = setup({ roles: [{ id: "root", spec: "claude:opus" }], research: true, features: { research: false } });
	expect(created[0]!.opts?.research).toBeUndefined();
	const s = session.snapshot();
	expect(s.research).toBeUndefined();
	expect(s.features.research).toBe(false);
	expect(() => session.setResearch(true)).toThrow(/off/);
	await rejects(session.chat("root", "q", undefined, { research: true }), /off/);
	expect((await session.forkSource()).research).toBeUndefined();
	expect(setup({ roles: [{ id: "root", spec: "claude:opus" }] }).session.snapshot().research).toBe(false);
});

test("setSideChat turns /btw off with a reason, closes an open chat and reports it", async () => {
	const { session } = setup({ roles: [{ id: "root", spec: "claude:opus" }] });
	const events: string[] = [];
	session.subscribeBtw((e) => void events.push(`btw:${e.kind}`));
	await session.btw("root", "q");
	await session.setSideChat("root", false, "Not now.");
	expect(events).toContain("btw:closed");
	expect(session.snapshot().roles.root!.sideChatOff).toEqual({ reason: "Not now." });
	await rejects(session.btw("root", "again"), /Not now\./);
	await session.setSideChat("root", false);
	await rejects(session.btw("root", "again"), /The side chat is off right now\./);
	await session.setSideChat("root", true);
	expect(session.snapshot().roles.root!.sideChatOff).toBeUndefined();
	await session.btw("root", "back");
});

test("an edit that changes a fixed model or effort is refused before anything is rewound", async () => {
	/** A fake whose conversation is its list of prompts; a checkpoint is how many there were. */
	class RewindBackend extends FakeBackend {
		rewinds: string[] = [];
		checkpoint() {
			return String(this.prompts.length);
		}
		async rewind(cp: string) {
			this.rewinds.push(cp);
			this.prompts.splice(Number(cp));
		}
	}
	const session = new Session({
		create: (kind, b) => new RewindBackend(kind, b.role, b.model, b.effort),
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		roles: [{ id: "root", spec: "claude:opus", effort: "high", fixed: { model: true, effort: true } }],
	});
	const backend = (session as unknown as { backends: Record<string, RewindBackend> }).backends.root!;
	await session.chat("root", "one");
	const one = session.history().find((e) => e.type === "user" && e.text === "one") as { mid: string };
	await rejects(session.edit("root", one.mid, "ONE", undefined, { spec: "claude:sonnet" }), /model is fixed/);
	await rejects(session.edit("root", one.mid, "ONE", undefined, { effort: "low" }), /effort is fixed/);
	expect(backend.rewinds).toEqual([]);
	// The settings the role already runs are no change.
	await session.edit("root", one.mid, "ONE", undefined, { spec: "claude:opus", effort: "high" });
	expect(backend.rewinds).toEqual(["0"]);
});

test("setFixed fixes and lifts a role's model and effort on a live session", async () => {
	const { session } = setup({ roles: [{ id: "root", label: "Root", spec: "claude:opus", effort: "high" }] });
	let states = 0;
	session.subscribe((e) => void (e.type === "state" && states++));
	session.setFixed("root", { model: true, effort: true, reason: "Plan." });
	expect(states).toBe(1);
	expect(session.snapshot().roles.root!.fixed).toEqual({ model: true, effort: true, reason: "Plan." });
	await rejects(session.setModel("root", "claude:sonnet"), /Plan\./);
	await rejects(session.setEffort("root", "low"), /Plan\./);
	await rejects(session.chat("root", "hi", undefined, { spec: "claude:sonnet" }), /Plan\./);
	session.setFixed("root", { model: true, effort: true, reason: "Plan." });
	expect(states).toBe(1);
	session.setFixed("root", undefined);
	expect(states).toBe(2);
	expect(session.snapshot().roles.root!.fixed).toBeUndefined();
	await session.setModel("root", "claude:sonnet");
	const after = states;
	session.setFixed("root", undefined);
	expect(states).toBe(after);
	expect(() => session.setFixed("nope", { model: true })).toThrow();
});

test("notifyUser is passed to every role's backend by default, not with features.notifications off, never to a side chat", async () => {
	const on = setup({ roles: [{ id: "root", spec: "claude:opus" }] });
	expect(on.created[0]!.opts?.notifyUser).toBe(true);
	await on.session.btw("root", "q");
	expect(on.created[1]!.opts?.notifyUser).toBeUndefined();
	const off = setup({ roles: [{ id: "root", spec: "claude:opus" }], features: { notifications: false } });
	expect(off.created[0]!.opts?.notifyUser).toBeUndefined();
});
