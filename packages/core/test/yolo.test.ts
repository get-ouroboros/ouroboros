import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { loadSaved, SessionStore, trackChoices } from "../src/persist.ts";
import { Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import { FakeBackend, noTs } from "./fake-backend.ts";
import { Scripted } from "./scripted-query.ts";

const parseSpec = (spec: string) => {
	const [kind, model] = spec.split(":") as [BackendKind, string];
	return { kind, model };
};

function setup(extra: Partial<SessionOptions> = {}) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		...extra,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events, created };
}

test("setYolo flips the snapshot, tells the page and every backend, and an unchanged value is a no-op", () => {
	const { session, builder, simplifier, events } = setup();
	expect(session.snapshot().yolo).toBe(false);
	session.setYolo(true);
	expect(session.snapshot().yolo).toBe(true);
	expect([builder.yolo, simplifier.yolo]).toEqual([true, true]);
	expect(events).toContainEqual({ type: "info", role: "builder", text: "YOLO on: agents in this chat run tools without asking for permission. Send /yolo to turn permission prompts back on.", setting: "yolo" });
	const n = events.length;
	session.setYolo(true);
	expect(events).toHaveLength(n);
	session.setYolo(false);
	expect([builder.yolo, simplifier.yolo]).toEqual([false, false]);
	expect(events).toContainEqual({ type: "info", role: "builder", text: "YOLO off: agents ask for permission again.", setting: "yolo" });
});

test("a session starts in yolo from its option, and backends made later get the current value", async () => {
	const { session, builder, created } = setup({ yolo: true });
	expect(builder.yolo).toBe(true);
	session.setYolo(false);
	// A different backend kind makes a new backend (the same kind switches the model in place).
	await session.setModel("builder", "agy:gemini");
	expect(created).toHaveLength(3);
	expect(created.at(-1)!.yolo).toBe(false);
	session.setYolo(true);
	await session.setModel("simplifier", "claude:sonnet");
	expect(created).toHaveLength(4);
	expect(created.at(-1)!.yolo).toBe(true);
});

test("setYolo is allowed mid-turn", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "go");
	session.setYolo(true);
	expect(builder.yolo).toBe(true);
	await session.stop();
	await running;
});

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("yolo is saved with the session without counting as a workspace preference", () => {
	const dir = mkdtempSync(join(tmpdir(), "yolo-test-"));
	dirs.push(dir);
	const { session } = setup();
	const store = new SessionStore({ id: "y1", cwd: "/tmp/x", rounds: 1, finish: "multi", roles: { builder: { spec: "claude:opus", sessionId: "s" }, simplifier: { spec: "agy:gemini" } } }, dir);
	const prefs: object[] = [];
	trackChoices(session, store, (p) => prefs.push(p));
	expect(loadSaved("y1", dir).yolo).toBeFalsy();
	session.setYolo(true);
	expect(loadSaved("y1", dir).yolo).toBe(true);
	session.setYolo(false);
	expect(loadSaved("y1", dir).yolo).toBe(false);
	expect(prefs).toEqual([]);
});

test("setLoopEnabled flips the state, starts from the option and is a no-op when unchanged", async () => {
	const { session, events } = setup({ loopEnabled: false });
	expect(session.snapshot().loopEnabled).toBe(false);
	session.setLoopEnabled(false);
	expect(events).toHaveLength(0);
	session.setLoopEnabled(true);
	expect(session.snapshot().loopEnabled).toBe(true);
	expect(events.filter((e) => e.type === "state")).toHaveLength(1);
	expect(setup().session.snapshot().loopEnabled).toBe(true);
	expect((await session.forkSource()).loopEnabled).toBe(true);
});

test("the Loop switch is saved with the session and reported to onChange only when it changes", () => {
	const dir = mkdtempSync(join(tmpdir(), "loop-test-"));
	dirs.push(dir);
	const { session } = setup({ loopEnabled: false });
	const store = new SessionStore({ id: "l1", cwd: "/tmp/x", rounds: 1, finish: "multi", roles: { builder: { spec: "claude:opus", sessionId: "s" }, simplifier: { spec: "agy:gemini" } } }, dir);
	const prefs: object[] = [];
	trackChoices(session, store, (p) => prefs.push(p));
	expect(loadSaved("l1", dir).loopEnabled).toBe(false);
	expect(prefs).toEqual([]);
	session.setLoopEnabled(true);
	expect(loadSaved("l1", dir).loopEnabled).toBe(true);
	expect(prefs).toEqual([{ loopEnabled: true }]);
	session.setYolo(true);
	expect(prefs).toHaveLength(1);
});

// --- Claude backend ---

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false, readOnlySandbox: false };

test("claude: yolo bypasses permissions but keeps canUseTool, which follows setYolo", async () => {
	const asked: unknown[] = [];
	const probe = new Probe({ ...base, yolo: true, askPermission: async (r) => (asked.push(r), false) });
	const on = probe.options();
	expect(on.permissionMode).toBe("bypassPermissions");
	expect(on.allowDangerouslySkipPermissions).toBe(true);
	expect(await on.canUseTool!("Bash", { command: "rm x" }, {} as never)).toMatchObject({ behavior: "allow" });
	probe.setYolo(false);
	// The running query's own canUseTool now asks again, and the next query starts in auto mode.
	expect(await on.canUseTool!("Bash", { command: "rm x" }, {} as never)).toMatchObject({ behavior: "deny" });
	expect(asked).toHaveLength(1);
	const off = probe.options();
	expect(off.permissionMode).toBe("auto");
	expect(off.allowDangerouslySkipPermissions).toBeUndefined();
	probe.setYolo(true);
	expect(await off.canUseTool!("Bash", { command: "rm x" }, {} as never)).toMatchObject({ behavior: "allow" });
	expect(asked).toHaveLength(1);
	expect(probe.options().permissionMode).toBe("bypassPermissions");
});

test("claude: turning yolo off mid-turn puts the running query back in auto mode, and a failure is ignored", async () => {
	const b = new Scripted({ yolo: true });
	const modes: string[] = [];
	const turn = b.send("go", () => {});
	await b.ready;
	(b.q as unknown as { setPermissionMode: (m: string) => Promise<void> }).setPermissionMode = async (m) => void modes.push(m);
	b.setYolo(false);
	expect(modes).toEqual(["auto"]);
	(b.q as unknown as { setPermissionMode: () => Promise<void> }).setPermissionMode = async () => {
		throw new Error("boom");
	};
	b.setYolo(true);
	b.setYolo(false);
	await Bun.sleep(1);
	b.q!.close();
	await turn.catch(() => {});
});

test("claude: askPermission can deny with a message the agent sees", async () => {
	const msg = "Tool calls that need approval aren't allowed here.";
	const deny = new Probe({ ...base, askPermission: async () => ({ allow: false, message: msg }) }).options();
	expect(await deny.canUseTool!("Bash", { command: "rm x" }, {} as never)).toEqual({ behavior: "deny", message: msg });
	const plain = new Probe({ ...base, askPermission: async () => false }).options();
	expect(await plain.canUseTool!("Bash", { command: "rm x" }, {} as never)).toEqual({ behavior: "deny", message: "The user denied this tool call." });
});
