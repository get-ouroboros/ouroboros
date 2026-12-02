import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import { loadSaved, SessionStore, type SavedSession } from "../src/persist.ts";
import type { BackendKind } from "@zolbooo/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

const parseSpec = (spec: string) => {
	const [kind, model] = spec.split(":") as [BackendKind, string];
	return { kind, model };
};

function setup(o: Partial<SessionOptions>) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, b) => {
			const f = new FakeBackend(kind, b.role, b.model, b.effort, [], b);
			created.push(f);
			return f;
		},
		parseSpec,
		cwd: "/tmp/x",
		rounds: 2,
		...o,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	return { session, created, events };
}

test("the default app's state carries labels and both features", () => {
	const { session, created } = setup({ builder: { spec: "claude:opus" }, simplifier: { spec: "agy:g" } });
	const s = session.snapshot();
	expect(created.map((b) => b.role)).toEqual(["builder", "simplifier", "planner"]);
	expect(s.agents).toEqual([
		{ id: "builder", label: "Builder", hasPane: true, primary: true },
		{ id: "simplifier", label: "Simplifier", hasPane: true, primary: false },
		{ id: "planner", label: "Planner", hasPane: false, primary: false },
	]);
	expect(s.rounds).toBe(2);
	expect(s.loop).toBe(false);
	expect(s.features).toEqual({ loop: true, plan: true });
	expect(Object.keys(s.roles)).toEqual(["builder", "simplifier"]);
	expect(s.planner).toBeDefined();
	expect(s.extra).toBeUndefined();
});

test("a session with a single custom role chats, and rejects loop and plan operations", async () => {
	const { session, created, events } = setup({
		roles: [{ id: "root", label: "Root", spec: "claude:mythos", effort: "high", fallbacks: ["opus"] }],
	});
	expect(created).toHaveLength(1);
	expect(created[0]!.opts?.fallbackModels).toEqual(["opus"]);
	const s = session.snapshot();
	expect(s.agents).toEqual([{ id: "root", label: "Root", hasPane: true, primary: true }]);
	// Without the loop the loop fields are left out of the state.
	for (const k of ["rounds", "finish", "loop", "canContinueLoop", "canHandOver"]) expect(k in s).toBe(false);
	expect(s.features).toEqual({ loop: false, plan: false });
	expect(Object.keys(s.roles)).toEqual(["root"]);
	expect(s.planner).toBeUndefined();

	// startLoop runs a plain chat turn on the primary role.
	await session.startLoop("do it");
	expect(created[0]!.prompts).toEqual(["do it"]);
	expect(events.some((e) => e.type === "turn-start" && e.role === "root")).toBe(true);
	expect(events.some((e) => e.type === "phase" || e.type === "loop-end")).toBe(false);

	await expect(session.startLoop()).rejects.toThrow(/loop is turned off/);
	await expect(session.continueLoop()).rejects.toThrow(/loop is turned off/);
	await expect(session.handOver()).rejects.toThrow(/loop is turned off/);
	expect(() => session.setRounds(3)).toThrow(/loop is turned off/);
	expect(() => session.setFinish("pr")).toThrow(/loop is turned off/);
	await expect(session.planChat("plan")).rejects.toThrow(/Plan mode is turned off/);
	await expect(session.buildPlan(false)).rejects.toThrow(/Plan mode is turned off/);
	await expect(session.chat("simplifier", "hi")).rejects.toThrow(/Unknown role/);
	await expect(session.setModel("planner", "claude:x")).rejects.toThrow(/Unknown role/);
	await session.reset();
	expect(created[0]!.resets).toBe(1);
});

test("builder only: no simplifier, plan still available", async () => {
	const { session, created } = setup({ builder: { spec: "claude:opus" } });
	expect(created.map((b) => b.role)).toEqual(["builder", "planner"]);
	expect(session.snapshot().features).toEqual({ loop: false, plan: true });
	await session.planChat("plan please");
	expect(created[1]!.prompts).toHaveLength(1);
	// With the loop off, a plan is always handed over as a chat message.
	await session.buildPlan(true);
	expect(created[0]!.prompts[0]).toContain("Implement this plan");
	expect(session.snapshot().loop).toBeUndefined();
});

test("features can turn off loop and plan in the default role set", async () => {
	const { session, created } = setup({ builder: { spec: "claude:opus" }, simplifier: { spec: "agy:g" }, features: { loop: false, plan: false } });
	expect(created.map((b) => b.role)).toEqual(["builder", "simplifier"]);
	await session.startLoop("task");
	expect(created[0]!.prompts).toEqual(["task"]);
	expect(created[1]!.prompts).toEqual([]);
});

test("asking for a feature without its role throws", () => {
	expect(() => setup({ roles: [{ id: "root", spec: "claude:x" }], features: { loop: true } })).toThrow(/simplifier/);
	expect(() => setup({ roles: [{ id: "root", spec: "claude:x" }], features: { plan: true } })).toThrow(/planner/);
});

test("a custom primary role runs the loop with the simplifier", async () => {
	const { session, created, events } = setup({
		roles: [
			{ id: "root", spec: "claude:x" },
			{ id: "simplifier", spec: "agy:g" },
		],
		rounds: 1,
	});
	expect(session.snapshot().features.loop).toBe(true);
	created[1]!.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("task");
	const starts = events.filter((e) => e.type === "turn-start").map((e) => (e as { role: string }).role);
	expect(starts).toEqual(["root", "simplifier", "root"]);
});

test("extra is reported in the state and replaced with setExtra", () => {
	const { session, events } = setup({ builder: { spec: "claude:opus" }, extra: { recon: "claude:haiku" } });
	expect(session.snapshot().extra).toEqual({ recon: "claude:haiku" });
	session.setExtra({ recon: "claude:sonnet", n: 2 });
	const last = events.at(-1);
	expect(last?.type === "state" && last.state.extra).toEqual({ recon: "claude:sonnet", n: 2 });
});

test("saved sessions: roles that aren't configured may be missing, extra round-trips", () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-roles-"));
	try {
		const store = new SessionStore({ id: "r1", cwd: "/w", roles: { root: { spec: "claude:x" } }, extra: { recon: { model: "haiku" }, list: [1, 2] } }, dir);
		store.setSessionId("root", "sess-1");
		const saved = loadSaved("r1", dir, ["root"]);
		expect(saved.roles).toEqual({ root: { spec: "claude:x", sessionId: "sess-1" } });
		expect(saved.extra).toEqual({ recon: { model: "haiku" }, list: [1, 2] });
		// The default app requires the builder.
		expect(() => loadSaved("r1", dir)).toThrow(/malformed/);
		store.setExtra({ other: true });
		expect(loadSaved("r1", dir, ["root"]).extra).toEqual({ other: true });

		// A builder-only session (no simplifier) loads with the default requirement.
		writeFileSync(join(dir, "b1.json"), JSON.stringify({ id: "b1", cwd: "/w", rounds: 2, updatedAt: "", roles: { builder: { spec: "claude:opus" } } }));
		expect(loadSaved("b1", dir).roles.simplifier).toBeUndefined();

		// Old files with builder and simplifier (no planner, no extra) still load.
		const old = { id: "o1", cwd: "/w", rounds: 2, updatedAt: "", roles: { builder: { spec: "claude:opus", sessionId: "a" }, simplifier: { spec: "agy:g" } } };
		writeFileSync(join(dir, "o1.json"), JSON.stringify(old));
		expect(loadSaved("o1", dir, ["builder", "simplifier"])).toEqual(old as SavedSession);

		// A role without a spec is malformed.
		writeFileSync(join(dir, "m1.json"), JSON.stringify({ id: "m1", cwd: "/w", rounds: 2, roles: { builder: { spec: "claude:opus" }, simplifier: {} } }));
		expect(() => loadSaved("m1", dir)).toThrow(/malformed/);

		// update() handles any role ids; without loop settings, rounds and finish are left out of the file.
		store.update({ root: { spec: "claude:y" } });
		const file = JSON.parse(readFileSync(join(dir, "r1.json"), "utf8"));
		expect(file.roles.root.spec).toBe("claude:y");
		expect("rounds" in file || "finish" in file).toBe(false);

		// A role saved under an old id loads under its alias.
		writeFileSync(join(dir, "a1.json"), JSON.stringify({ id: "a1", cwd: "/w", updatedAt: "", roles: { builder: { spec: "claude:opus", sessionId: "s" } } }));
		expect(() => loadSaved("a1", dir, ["root"])).toThrow(/malformed/);
		expect(loadSaved("a1", dir, ["root"], { builder: "root" }).roles).toEqual({ root: { spec: "claude:opus", sessionId: "s" } });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("roleAliases moves restored events saved under an old role id", () => {
	const { session } = setup({
		roles: [{ id: "root", spec: "claude:opus" }],
		roleAliases: { builder: "root" },
		restore: {
			events: [
				{ type: "user", role: "builder", text: "hi", source: "chat" },
				{ type: "turn-start", role: "builder", turn: 3 },
			],
		},
	});
	expect(session.history()).toEqual([
		{ type: "user", role: "root", text: "hi", source: "chat" },
		{ type: "turn-start", role: "root", turn: 3 },
		{ type: "turn-end", role: "root", turn: 3, stopReason: "cancelled" },
	]);
});
