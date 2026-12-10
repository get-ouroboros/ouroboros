import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSaved, SessionStore, trackChoices, WorkspacePrefsStore, type WorkspacePrefs } from "../src/persist.ts";
import { Session } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "prefs-test-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("a missing file gives empty preferences", () => {
	expect(new WorkspacePrefsStore(join(tmp(), "nope", "p.json")).get("/a")).toEqual({});
});

test("preferences are saved per directory and survive a new store", () => {
	const path = join(tmp(), "sub", "p.json");
	const s = new WorkspacePrefsStore(path);
	s.update("/a", { roles: { builder: { spec: "claude:x", effort: "high" }, simplifier: { spec: "claude:p" } }, rounds: 3, finish: "pr" });
	s.update("/b", { rounds: 1 });
	const again = new WorkspacePrefsStore(path);
	expect(again.get("/a")).toEqual({ roles: { builder: { spec: "claude:x", effort: "high" }, simplifier: { spec: "claude:p" } }, rounds: 3, finish: "pr" });
	expect(again.get("/b")).toEqual({ rounds: 1 });
	expect(again.get("/c")).toEqual({});
});

test("malformed entries are dropped", () => {
	const path = join(tmp(), "p.json");
	writeFileSync(path, JSON.stringify({ "/a": { rounds: 99, finish: "nope", roles: { builder: { spec: "" }, simplifier: { spec: "claude:p", effort: "huge" } } } }));
	expect(new WorkspacePrefsStore(path).get("/a")).toEqual({ roles: { simplifier: { spec: "claude:p" } } });
	writeFileSync(path, "not json");
	const s = new WorkspacePrefsStore(path);
	expect(s.get("/a")).toEqual({});
	s.update("/a", { rounds: 2 });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "/a": { rounds: 2 } });
});

/** Opened like the default simplifier: no effort given, but the session reports the model id's "medium". */
function tracked() {
	const session = new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (spec) => {
			const [kind, model] = spec.includes(":") ? (spec.split(":") as [BackendKind, string]) : (["claude", spec] as [BackendKind, string]);
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus", effort: "low" },
		simplifier: { spec: "agy:gemini-4-neon-medium" },
		rounds: 2,
		finish: "multi",
	});
	const store = new SessionStore({ id: "s1", cwd: "/tmp/x", rounds: 2, finish: "multi", roles: { builder: { spec: "claude:opus", effort: "low" }, simplifier: { spec: "agy:gemini-4-neon-medium" } } }, tmp());
	const writes: WorkspacePrefs[] = [];
	trackChoices(session, store, (p) => writes.push(p));
	return { session, writes };
}

test("trackChoices: starting values normalised by the session are not a change", () => {
	const { session, writes } = tracked();
	session.setRounds(2); // emits a state event with nothing changed
	expect(writes).toEqual([]);
});

test("trackChoices: a changed choice is reported with the full snapshot", () => {
	const { session, writes } = tracked();
	session.setRounds(5);
	expect(writes).toHaveLength(1);
	expect(writes[0]!.rounds).toBe(5);
	expect(writes[0]!.finish).toBe("multi");
	expect(writes[0]!.roles?.builder?.spec).toBe("claude:opus");
	session.setRounds(5);
	expect(writes).toHaveLength(1);
});

test("update merges into the saved preferences and keeps the Loop switch", () => {
	const s = new WorkspacePrefsStore(join(tmp(), "p.json"));
	s.update("/a", { loopEnabled: false });
	s.update("/a", { rounds: 4, finish: "multi" });
	s.update("/a", { rounds: undefined, loopEnabled: true });
	expect(s.get("/a")).toEqual({ rounds: 4, finish: "multi", loopEnabled: true });
});

test("a Plan switch saved before plan mode was removed is dropped", () => {
	const path = join(tmp(), "p.json");
	writeFileSync(path, JSON.stringify({ "/a": { plan: true, loopEnabled: false } }));
	const s = new WorkspacePrefsStore(path);
	expect(s.get("/a")).toEqual({ loopEnabled: false });
	s.update("/a", { rounds: 1 });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "/a": { loopEnabled: false, rounds: 1 } });
});

test("workspace prefs saved with the removed \"commit\" finish load as \"multi\"", () => {
	const file = join(tmp(), "prefs.json");
	writeFileSync(file, JSON.stringify({ "/w": { finish: "commit", rounds: 2 }, "/x": { finish: "bogus" } }));
	const store = new WorkspacePrefsStore(file);
	expect(store.get("/w").finish).toBe("multi");
	expect(store.get("/x").finish).toBeUndefined();
});

test("implementer prefs round-trip, drop invalid values and are tracked as a choice", () => {
	const file = join(tmp(), "prefs.json");
	const store = new WorkspacePrefsStore(file);
	store.update("/a", { implementer: { model: "opus", effort: "high" } });
	expect(store.get("/a").implementer).toEqual({ model: "opus", effort: "high" });
	writeFileSync(file, JSON.stringify({ "/b": { implementer: { model: "bad model", effort: "high" } }, "/c": { implementer: { model: "haiku", effort: "huge" } }, "/d": { rounds: 2 } }));
	const again = new WorkspacePrefsStore(file);
	expect(again.get("/b").implementer).toBeUndefined();
	expect(again.get("/c").implementer).toBeUndefined();
	expect(again.get("/d")).toEqual({ rounds: 2 });
	const { session, writes } = tracked();
	session.setImplementer({ model: "opus" });
	expect(writes).toHaveLength(1);
	expect(writes[0]!.implementer).toEqual({ model: "opus", effort: "medium" });
});

test("SessionStore saves implementer and loadSaved ignores a malformed one", () => {
	const dir = tmp();
	const store = new SessionStore({ id: "s2", cwd: "/tmp/x", roles: { builder: { spec: "claude:opus", sessionId: "x" } } }, dir);
	store.update({ builder: { spec: "claude:opus" } }, undefined, undefined, { model: "haiku", effort: "low" });
	expect(loadSaved("s2", dir).implementer).toEqual({ model: "haiku", effort: "low" });
	const f = join(dir, "s2.json");
	writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), implementer: { model: "", effort: "low" } }));
	expect(loadSaved("s2", dir).implementer).toBeUndefined();
});

test("trackChoices: a backend changing its own model updates the store but not the workspace preferences", async () => {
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
		builder: { spec: "claude:opus", effort: "low" },
		simplifier: { spec: "agy:gemini-4-neon-medium" },
		rounds: 2,
		finish: "multi",
	});
	const dir = tmp();
	const store = new SessionStore({ id: "s9", cwd: "/tmp/x", rounds: 2, finish: "multi", roles: { builder: { spec: "claude:opus", effort: "low", sessionId: "x" }, simplifier: { spec: "agy:gemini-4-neon-medium" } } }, dir);
	const writes: WorkspacePrefs[] = [];
	trackChoices(session, store, (p) => writes.push(p));
	const simplifier = created[1]!;
	simplifier.replies = [async () => (simplifier.hop("gemini-4-neon-high"), { text: "ok", stopReason: "end_turn" })];
	await session.chat("simplifier", "hi");
	expect(loadSaved("s9", dir).roles?.simplifier?.spec).toBe("agy:gemini-4-neon-high");
	expect(writes).toEqual([]);
	await session.setModel("builder", "claude:sonnet");
	expect(writes).toHaveLength(1);
	expect(writes[0]!.roles?.builder?.spec).toBe("claude:sonnet");
	expect(writes[0]!.roles?.simplifier?.spec).toBe("agy:gemini-4-neon-medium");
});

test("trackChoices: an agy effort pick moves the preferred model id, and picking the model a backend moved to is a change", async () => {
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
		builder: { spec: "claude:opus", effort: "low" },
		simplifier: { spec: "agy:gemini-4-neon-medium" },
		rounds: 2,
		finish: "multi",
	});
	const store = new SessionStore({ id: "s10", cwd: "/tmp/x", rounds: 2, finish: "multi", roles: { builder: { spec: "claude:opus", effort: "low" }, simplifier: { spec: "agy:gemini-4-neon-medium" } } }, tmp());
	const writes: WorkspacePrefs[] = [];
	trackChoices(session, store, (p) => writes.push(p));
	await session.setEffort("simplifier", "high");
	expect(writes.at(-1)!.roles?.simplifier).toEqual({ spec: "agy:gemini-4-neon-high", effort: "high" });
	// After a fallback hop, an effort pick still applies to the preferred model, not the one moved to.
	const simplifier = created[1]!;
	simplifier.replies = [async () => (simplifier.hop("gemini-4-carbon-low"), { text: "ok", stopReason: "end_turn" })];
	await session.chat("simplifier", "hi");
	await session.setEffort("simplifier", "xhigh");
	expect(writes.at(-1)!.roles?.simplifier).toEqual({ spec: "agy:gemini-4-neon-xhigh", effort: "xhigh" });
	// Picking the model the backend is already on changes the preference though the saved session already has it.
	const n = writes.length;
	await session.setModel("simplifier", "agy:gemini-4-carbon-xhigh");
	expect(writes).toHaveLength(n + 1);
	expect(writes.at(-1)!.roles?.simplifier?.spec).toBe("agy:gemini-4-carbon-xhigh");
});
