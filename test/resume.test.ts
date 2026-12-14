import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHistory, loadSaved, loadWorkspace, saveWorkspace, parseModelSpec, Session, SessionStore, type SavedSession } from "@get-ouroboros/ouroboros-core";
import { type BackendOptions, DEFAULTS, type SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { FakeBackend } from "../packages/core/test/fake-backend.ts";
import { CliError, implementerFrom, parseCli } from "../src/cli.ts";

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "builder-test-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const saved = (cwd: string): SavedSession => ({
	id: "abc123",
	cwd,
	rounds: 4,
	finish: "pr",
	updatedAt: "",
	roles: {
		builder: { spec: "claude:claude-x", effort: "high", sessionId: "c-1" },
		simplifier: { spec: "agy:gemini-y", sessionId: "a-1" },
	},
});
const noLoad = (id: string): SavedSession => {
	throw new Error(`no saved session "${id}"`);
};

test("parseCli: defaults and --help", () => {
	const c = parseCli([], noLoad);
	expect(c.remote).toBe(false);
	for (const a of ["rc", "remote-control"]) {
		const r = parseCli([a], noLoad);
		expect(r.remote).toBe(true);
		expect(r.task).toBe("");
	}
	const rt = parseCli(["rc", "fix", "it"], noLoad);
	expect([rt.remote, rt.task]).toEqual([true, "fix it"]);
	const ry = parseCli(["--yolo", "rc", "do x"], noLoad);
	expect([ry.remote, ry.yolo, ry.task]).toEqual([true, true, "do x"]);
	const ro = parseCli(["rc", "--yolo", "do x"], noLoad);
	expect([ro.remote, ro.yolo, ro.task]).toEqual([true, true, "do x"]);
	const rd = parseCli(["--", "rc", "fix", "it"], noLoad);
	expect([rd.remote, rd.task]).toEqual([false, "rc fix it"]);
	const rcd = parseCli(["rc", "--", "rc", "fix"], noLoad);
	expect([rcd.remote, rcd.task]).toEqual([true, "rc fix"]);
	const rp = parseCli(["fix", "rc"], noLoad);
	expect([rp.remote, rp.task]).toEqual([false, "fix rc"]);
	expect(c.builder.spec).toBe("claude:claude-opus-5-5");
	expect(c.builder.effort).toBe("medium");
	expect(c.finish).toBe("multi");
	expect(() => parseCli(["--finish", "commit"], noLoad)).toThrow(/--finish must be one of multi, pr, custom/);
	expect(parseCli(["--finish", "pr"], noLoad).finish).toBe("pr");
	expect(() => parseCli(["--finish", "merge"], noLoad)).toThrow(/--finish must be one of multi, pr, custom/);
	expect(c.resume).toBeUndefined();
	expect(parseCli(["-h"], noLoad).help).toBe(true);
	expect(parseCli(["-v"], noLoad).version).toBe(true);
});

test("parseCli: --resume / -r loads the saved session, explicit flags win", () => {
	const cwd = tmp();
	const ids: string[] = [];
	const load = (id: string) => (ids.push(id), saved(cwd));
	const c = parseCli(["--resume", "abc123"], load);
	expect(ids).toEqual(["abc123"]);
	expect(c.resume?.id).toBe("abc123");
	expect(c.cwd).toBe(cwd);
	expect(c.rounds).toBe(4);
	expect(c.finish).toBe("pr");
	expect(c.builder).toEqual({ spec: "claude:claude-x", effort: "high" });
	expect(c.simplifier).toEqual({ spec: "agy:gemini-y", effort: undefined });

	const d = parseCli(["-r", "abc123", "--builder-effort", "max", "--rounds", "1", "--finish", "custom", "task", "here"], load);
	expect(d.builder.effort).toBe("max");
	expect(d.rounds).toBe(1);
	expect(d.finish).toBe("custom");
	expect(d.task).toBe("task here");
});

test("parseCli: Loop starts on, or with the resumed session's value", () => {
	const cwd = tmp();
	expect(parseCli([], noLoad).loopEnabled).toBe(true);
	expect(parseCli(["--resume", "abc123"], () => ({ ...saved(cwd), loopEnabled: false })).loopEnabled).toBe(false);
	expect(parseCli(["--resume", "abc123"], () => saved(cwd)).loopEnabled).toBe(true);
});

test("parseCli: --yolo is the launch flag only; a resumed session's own yolo stays on that session", () => {
	const cwd = tmp();
	const c = parseCli(["--resume", "abc123"], () => ({ ...saved(cwd), yolo: true }));
	expect(c.yolo).toBe(false);
	expect(c.resume?.yolo).toBe(true);
	expect(parseCli(["--resume", "abc123", "--yolo"], () => saved(cwd)).yolo).toBe(true);
});

test("parseCli: --*-effort on an agy model swaps the model id's effort suffix", () => {
	const c = parseCli(["--simplifier-model", "agy:gemini-4-neon-low", "--simplifier-effort", "high"], noLoad);
	expect(c.simplifier).toEqual({ spec: "agy:gemini-4-neon-high" });
	expect(() => parseCli(["--simplifier-model", "agy:gemini-y", "--simplifier-effort", "high"], noLoad)).toThrow(/no effort suffix/);
});

test("parseCli: bad --resume ids and missing sessions are errors", () => {
	expect(() => parseCli(["--resume", "../etc"], noLoad)).toThrow(CliError);
	expect(() => parseCli(["--resume", "nope"], noLoad)).toThrow(/--resume: no saved session "nope"/);
	expect(() => parseCli(["--resume"], noLoad)).toThrow(CliError);
});

test("SessionStore: writes only once started, round-trips through loadSaved", () => {
	const dir = tmp();
	const store = new SessionStore(
		{ id: "s1", cwd: "/w", rounds: 2, roles: { builder: { spec: "claude:m" }, simplifier: { spec: "agy:g" } } },
		dir,
	);
	store.update({ builder: { spec: "claude:m2" }, simplifier: { spec: "agy:g" } }, 3, "pr");
	expect(store.started).toBe(false);
	expect(() => loadSaved("s1", dir)).toThrow(/no saved session/);

	store.setSessionId("builder", "c-9");
	expect(store.started).toBe(true);
	const s = loadSaved("s1", dir);
	expect(s.roles.builder).toEqual({ spec: "claude:m2", sessionId: "c-9" });
	expect(s.rounds).toBe(3);
	expect(s.finish).toBe("pr");

	// A new backend kind drops that role's session id.
	store.setSessionId("simplifier", "a-9");
	store.update({ builder: { spec: "agy:g2" }, simplifier: { spec: "agy:g" } }, 3);
	const t = JSON.parse(readFileSync(join(dir, "s1.json"), "utf8")) as SavedSession;
	expect(t.roles.builder!.sessionId).toBeUndefined();
	expect(t.roles.simplifier!.sessionId).toBe("a-9");
});

test("SessionStore: save(true) writes a session that never started, so a restart can reopen it", () => {
	const dir = tmp();
	const store = new SessionStore({ id: "e1", cwd: dir, rounds: 2, roles: { builder: { spec: "claude:m" }, simplifier: { spec: "agy:g" } } }, dir);
	store.save();
	expect(() => loadSaved("e1", dir)).toThrow(/no saved session/);
	store.save(true);
	const s = loadSaved("e1", dir);
	expect(s.roles.builder).toEqual({ spec: "claude:m" });
	expect(s.rounds).toBe(2);
	saveWorkspace("w1", ["e1"], dir);
	const cfg = parseCli(["--resume", "w1"], (id) => loadSaved(id, dir), (id) => loadWorkspace(id, dir));
	expect(cfg.resume?.id).toBe("e1");
	expect(cfg.workspace).toBe("w1");
});

test("SessionStore: flushHistory(true) writes an unstarted session's transcript, replacing a stale one after /clear", () => {
	const dir = tmp();
	const store = new SessionStore({ id: "h1", cwd: dir, roles: { builder: { spec: "claude:m" } } }, dir);
	// An empty session renamed: nothing is written until forced.
	store.scheduleHistory(() => ({ events: [], title: "Mine", titleManual: true }));
	store.flushHistory();
	expect(loadHistory("h1", dir)).toBeUndefined();
	store.flushHistory(true);
	expect(loadHistory("h1", dir)?.title).toBe("Mine");
	// Started, then cleared (the session id is dropped): the forced flush replaces the old transcript.
	store.setSessionId("builder", "c-1");
	store.scheduleHistory(() => ({ events: [{ type: "user", text: "hi" } as SessionEvent] }));
	store.flushHistory();
	expect(loadHistory("h1", dir)?.events).toHaveLength(1);
	store.setSessionId("builder", undefined);
	store.scheduleHistory(() => ({ events: [] }));
	store.flushHistory();
	expect(loadHistory("h1", dir)?.events).toHaveLength(1);
	store.flushHistory(true);
	expect(loadHistory("h1", dir)?.events).toEqual([]);
	// An untouched session has no pending transcript, so nothing new is written.
	const empty = new SessionStore({ id: "h2", cwd: dir, roles: { builder: { spec: "claude:m" } } }, dir);
	empty.flushHistory(true);
	expect(loadHistory("h2", dir)).toBeUndefined();
});

test("SessionStore: Loop on/off is saved and read back by loadSaved", () => {
	const dir = tmp();
	const store = new SessionStore({ id: "l1", cwd: "/w", roles: { builder: { spec: "claude:m" } } }, dir);
	store.setSessionId("builder", "c-1");
	store.setLoopEnabled(false);
	expect(loadSaved("l1", dir).loopEnabled).toBe(false);

	// A value set before the session starts is written by the first save.
	const early = new SessionStore({ id: "l2", cwd: "/w", roles: { builder: { spec: "claude:m" } } }, dir);
	early.setLoopEnabled(false);
	expect(() => loadSaved("l2", dir)).toThrow(/no saved session/);
	early.setSessionId("builder", "c-2");
	expect(loadSaved("l2", dir).loopEnabled).toBe(false);
});

test("a session saved with a planner role (before plan mode was removed) still resumes; the planner is ignored", () => {
	const dir = tmp();
	const roles = { builder: { spec: "claude:m", effort: "high", sessionId: "c-1" }, simplifier: { spec: "agy:g", sessionId: "a-1" }, planner: { spec: "claude:claude-mythos-5-2", effort: "high", sessionId: "pl-1" } };
	writeFileSync(join(dir, "p1.json"), JSON.stringify({ id: "p1", cwd: "/tmp", rounds: 2, finish: "commit", updatedAt: "", roles }));
	const c = parseCli(["--resume", "p1"], (id) => loadSaved(id, dir));
	expect(c.finish).toBe("multi"); // the removed "commit" finish reads as "multi"
	expect(c.builder).toEqual({ spec: "claude:m", effort: "high" });
	expect(c.simplifier).toEqual({ spec: "agy:g", effort: undefined });
	expect(c.resume?.roles.builder?.sessionId).toBe("c-1");
	expect("planner" in c).toBe(false);
	// Saving it again (as the CLI does, with the roles it configures) drops the planner.
	const store = new SessionStore({ id: "p1", cwd: "/tmp", rounds: 2, roles: { builder: c.builder, simplifier: c.simplifier } }, dir);
	store.setSessionId("builder", "c-1");
	expect(Object.keys(loadSaved("p1", dir).roles)).toEqual(["builder", "simplifier"]);
});

test("a session saved with an unknown finish resumes with the --finish flag or the default", () => {
	const dir = tmp();
	const roles = { builder: { spec: "claude:m" }, simplifier: { spec: "agy:g" } };
	writeFileSync(join(dir, "f1.json"), JSON.stringify({ id: "f1", cwd: "/tmp", rounds: 2, finish: "merge", updatedAt: "", roles }));
	expect(loadSaved("f1", dir).finish).toBeUndefined();
	expect(parseCli(["--resume", "f1"], (id) => loadSaved(id, dir)).finish).toBe(DEFAULTS.finish);
	expect(parseCli(["--resume", "f1", "--finish", "pr"], (id) => loadSaved(id, dir)).finish).toBe("pr");
});

test("session ids from the backends are persisted; state changes update the store", async () => {
	const dir = tmp();
	const store = new SessionStore(
		{ id: "s2", cwd: "/w", rounds: 2, roles: { builder: { spec: "claude:m1" }, simplifier: { spec: "agy:m1" } } },
		dir,
	);
	const made: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const opts: Partial<BackendOptions> = { resumeSessionId: o.role === "builder" ? "c-old" : undefined };
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], opts);
			// Like the real backends: report the session id once a turn runs.
			b.replies.push(async () => {
				store.setSessionId(o.role, opts.resumeSessionId ?? `${o.role}-new`);
				return { text: "ok", stopReason: "end_turn" };
			});
			made.push(b);
			return b;
		},
		parseSpec: parseModelSpec,
		cwd: "/w",
		builder: { spec: "claude:m1", effort: "low" },
		simplifier: { spec: "agy:m1" },
		rounds: 2,
	});
	session.subscribe((e) => {
		if (e.type === "state") store.update(e.state.roles, e.state.rounds);
	});
	await session.chat("builder", "hi");
	await session.chat("simplifier", "hi");
	await session.setEffort("builder", "max");
	const s = loadSaved("s2", dir);
	expect(s.roles.builder).toEqual({ spec: "claude:m1", effort: "max", sessionId: "c-old" });
	expect(s.roles.simplifier).toEqual({ spec: "agy:m1", sessionId: "simplifier-new" });
	await session.close();
});

const fakeSession = (restore?: ConstructorParameters<typeof Session>[0]["restore"]) =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort),
		parseSpec: parseModelSpec,
		cwd: "/w",
		builder: { spec: "claude:m1" },
		simplifier: { spec: "agy:m1" },
		rounds: 2,
		restore,
	});

test("SessionStore: transcript is written once started, debounced, and read back by loadHistory", async () => {
	const dir = tmp();
	const store = new SessionStore({ id: "h1", cwd: "/w", rounds: 2, roles: { builder: { spec: "claude:m" }, simplifier: { spec: "agy:g" } } }, dir);
	const events: SessionEvent[] = [{ type: "info", text: "x" }];
	store.scheduleHistory(() => ({ title: "T", lastTask: "task", events }), 5);
	store.flushHistory();
	expect(loadHistory("h1", dir)).toBeUndefined(); // not started yet
	store.setSessionId("builder", "c-1");
	store.scheduleHistory(() => ({ title: "T", lastTask: "task", events }), 5);
	await Bun.sleep(30);
	expect(loadHistory("h1", dir)).toEqual({ title: "T", lastTask: "task", events });
	expect(loadHistory("missing", dir)).toBeUndefined();
	expect(loadHistory("../x", dir)).toBeUndefined();
});

test("a resumed session replays the saved transcript and continues after it", async () => {
	const first = fakeSession();
	await first.chat("builder", "hello");
	first.title = "Greeting";
	const transcript = { title: first.title, lastTask: "the task", events: first.history() };
	await first.close();
	// Round-trip through JSON like the file does.
	const restore = JSON.parse(JSON.stringify(transcript)) as typeof transcript;

	const second = fakeSession(restore);
	expect(second.history()).toEqual(transcript.events);
	expect(second.snapshot().title).toBe("Greeting");
	expect(second.snapshot().lastTask).toBe("the task");
	const oldTurns = transcript.events.flatMap((e) => (e.type === "turn-start" ? [e.turn] : []));
	expect(oldTurns.length).toBeGreaterThan(0);
	await second.chat("builder", "again");
	const newStart = second.history().filter((e) => e.type === "turn-start").at(-1) as Extract<SessionEvent, { type: "turn-start" }>;
	expect(newStart.turn).toBeGreaterThan(Math.max(...oldTurns));
	expect(second.history().slice(0, transcript.events.length)).toEqual(transcript.events);
	await second.close();
});

test("restoring closes turns, permission prompts and questions left open by a crash", async () => {
	const s = fakeSession({
		events: [
			{ type: "turn-start", role: "builder", turn: 7 },
			{ type: "permission", id: "p3", role: "builder", tool: "Bash", summary: "ls" },
			{ type: "question", id: "q2", role: "builder", questions: [] },
			{ type: "user", role: "builder", text: "steer", source: "steer", id: "s4", queued: true, turn: 7 },
		],
	});
	expect(s.history().slice(4)).toEqual([
		{ type: "permission-resolved", id: "p3", allow: false },
		{ type: "question-resolved", id: "q2" },
		{ type: "turn-end", role: "builder", turn: 7, stopReason: "cancelled", canContinue: true },
	]);
	expect(s.snapshot().busy).toBe(false);
	await s.close();
});

test("parseCli: a resumed workspace session reopens under its root", () => {
	const root = tmp();
	const sub = join(root, "pkg");
	mkdirSync(sub);
	const c = parseCli(["-r", "abc123"], () => ({ ...saved(sub), root }));
	expect(c.cwd).toBe(root);
	expect(c.sessionCwd).toBe(sub);
	const d = parseCli(["-r", "abc123"], () => saved(sub));
	expect([d.cwd, d.sessionCwd]).toEqual([sub, sub]);
	const other = tmp();
	const e = parseCli(["-r", "abc123", "--cwd", other], () => ({ ...saved(sub), root }));
	expect([e.cwd, e.sessionCwd]).toEqual([other, other]);
	// A --cwd containing the session's directory keeps the session there.
	const f = parseCli(["-r", "abc123", "--cwd", root], () => ({ ...saved(sub), root }));
	expect([f.cwd, f.sessionCwd]).toEqual([root, sub]);
	const g = parseCli(["-r", "abc123", "--cwd", sub], () => ({ ...saved(sub), root }));
	expect([g.cwd, g.sessionCwd]).toEqual([sub, sub]);
});

test("SessionStore: writes the workspace root", () => {
	const dir = tmp();
	const store = new SessionStore({ id: "w1", cwd: "/w/pkg", root: "/w", rounds: 2, roles: { builder: { spec: "claude:m" } } }, dir);
	store.setSessionId("builder", "x");
	expect(JSON.parse(readFileSync(join(dir, "w1.json"), "utf8")).root).toBe("/w");
});

const workspaceAt = (srv: unknown) => () => ({ id: "w1", sessions: ["s1"], server: srv, updatedAt: "" });
const loadWorkspaceW1 = (id: string) => {
	if (id !== "w1") return undefined;
	return { id: "w1", sessions: ["p1", "gone", "e1"], updatedAt: "" };
};
const loadHaikuImplementer = (): SavedSession => ({ ...saved("/tmp"), implementer: { model: "haiku", effort: "low" } });

test("parseCli --resume: reuses a workspace's saved address, ignores a bad one, --port wins", () => {
	const server = { host: "calm-otter-1.localhost", port: 4321, token: "t0k" };
	const good = parseCli(["--resume", "w1"], () => saved(process.cwd()), workspaceAt(server));
	expect(good.server).toEqual(server);
	expect(good.port).toBe(4321);
	expect(parseCli(["--resume", "w1", "--port", "5000"], () => saved(process.cwd()), workspaceAt(server)).port).toBe(5000);
	const bad = parseCli(["--resume", "w1"], () => saved(process.cwd()), workspaceAt({ ...server, host: "evil.com" }));
	expect(bad.server).toBeUndefined();
	expect(bad.port).not.toBe(4321);
});

test("saveWorkspace / loadWorkspace: round-trip, missing file, invalid id", () => {
	const dir = tmp();
	expect(loadWorkspace("w1", dir)).toBeUndefined();
	const server = { host: "calm-otter-1.localhost", port: 4321, token: "t0k" };
	saveWorkspace("w1", ["a1", "b1"], dir, server);
	expect(loadWorkspace("w1", dir)).toMatchObject({ id: "w1", sessions: ["a1", "b1"], server });
	expect(() => loadWorkspace("../x", dir)).toThrow(/invalid workspace id/);
});

test("saveWorkspace / loadWorkspace: folders round-trip; malformed folders are dropped", () => {
	const dir = tmp();
	saveWorkspace("w1", ["a1"], dir, undefined, ["/x/a", "/x/b"]);
	expect(loadWorkspace("w1", dir)?.folders).toEqual(["/x/a", "/x/b"]);
	saveWorkspace("w2", ["a1"], dir, undefined, []);
	expect(loadWorkspace("w2", dir)?.folders).toBeUndefined();
	writeFileSync(join(dir, "w3.workspace.json"), JSON.stringify({ id: "w3", sessions: ["a1"], folders: ["/ok", 3, null] }));
	expect(loadWorkspace("w3", dir)?.folders).toEqual(["/ok"]);
	writeFileSync(join(dir, "w4.workspace.json"), JSON.stringify({ id: "w4", sessions: ["a1"], folders: "nope" }));
	expect(loadWorkspace("w4", dir)?.folders).toBeUndefined();
	expect(parseCli(["--resume", "w1"], () => saved(process.cwd()), (id) => loadWorkspace(id, dir)).folders).toEqual(["/x/a", "/x/b"]);
	expect(parseCli([], () => saved(process.cwd())).folders).toEqual([]);
});

test("parseCli: --resume <workspace id> resumes the primary session and lists the others", () => {
	const root = tmp();
	const sub = join(root, "sub");
	mkdirSync(sub);
	const sessions: Record<string, SavedSession> = {
		p1: { ...saved(root), id: "p1", root },
		e1: { ...saved(sub), id: "e1", root, rounds: 2 },
	};
	const load = (id: string) => {
		if (!sessions[id]) throw new Error(`no saved session "${id}"`);
		return sessions[id];
	};
	const c = parseCli(["--resume", "w1"], load, loadWorkspaceW1);
	expect(c.workspace).toBe("w1");
	expect(c.resume?.id).toBe("p1");
	expect(c.cwd).toBe(root);
	expect(c.rounds).toBe(4);
	expect(c.resumeMore.map((s) => s.id)).toEqual(["e1"]);
	expect(c.warnings).toEqual([expect.stringMatching(/gone/)]);

	// A plain session id still works.
	const d = parseCli(["--resume", "e1"], load, loadWorkspaceW1);
	expect(d.workspace).toBeUndefined();
	expect(d.resume?.id).toBe("e1");
	expect(d.resumeMore).toEqual([]);
	expect(() => parseCli(["--resume", "nope"], load, loadWorkspaceW1)).toThrow(/no saved session "nope"/);
});

test("parseCli: flags marks the settings given by a flag", () => {
	expect(parseCli([], noLoad).flags).toEqual({ builder: false, simplifier: false, rounds: false, finish: false, implementerModel: false, implementerEffort: false });
	expect(parseCli(["--builder-effort", "max", "--simplifier-model", "agy:p", "--rounds", "3"], noLoad).flags).toEqual({ builder: true, simplifier: true, rounds: true, finish: false, implementerModel: false, implementerEffort: false });
});

test("parseCli: implementer flags, saved value on resume, flags win", () => {
	expect(parseCli([], noLoad).implementer).toEqual({ model: "sonnet", effort: "medium" });
	const c = parseCli(["--implementer-model", "claude:opus", "--implementer-effort", "high"], noLoad);
	expect(c.implementer).toEqual({ model: "opus", effort: "high" });
	expect(c.flags).toMatchObject({ implementerModel: true, implementerEffort: true });
	for (const id of ["claude-sonnet-5-5[1m]", "claude-sonnet-4-5@20250929", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-gov.anthropic.claude-3-5-sonnet-20240620-v1:0"])
		expect(parseCli(["--implementer-model", id], noLoad).implementer.model).toBe(id);
	expect(parseCli(["--implementer-model", "Claude:Opus"], noLoad).implementer.model).toBe("opus");
	for (const bad of ["a b", "sonet", "low", "gpt-5"]) expect(() => parseCli(["--implementer-model", bad], noLoad)).toThrow(/--implementer-model/);
	expect(() => parseCli(["--implementer-effort", "huge"], noLoad)).toThrow(/--implementer-effort must be one of/);
	expect(parseCli(["-r", "abc123"], loadHaikuImplementer).implementer).toEqual({ model: "haiku", effort: "low" });
	expect(parseCli(["-r", "abc123", "--implementer-effort", "max"], loadHaikuImplementer).implementer).toEqual({ model: "haiku", effort: "max" });
});

test("implementerFrom: a folder's saved implementer keeps the fields no flag gives", () => {
	const folderSaved = { model: "opus", effort: "low" } as const;
	const cfg = parseCli(["--implementer-effort", "high"], noLoad);
	expect(implementerFrom(folderSaved, cfg.implementer, cfg.flags)).toEqual({ model: "opus", effort: "high" });
	const both = parseCli(["--implementer-model", "haiku", "--implementer-effort", "max"], noLoad);
	expect(implementerFrom(folderSaved, both.implementer, both.flags)).toEqual({ model: "haiku", effort: "max" });
	const none = parseCli([], noLoad);
	expect(implementerFrom(folderSaved, none.implementer, none.flags)).toEqual(folderSaved);
	expect(implementerFrom(undefined, none.implementer, none.flags)).toEqual({ model: "sonnet", effort: "medium" });
});
