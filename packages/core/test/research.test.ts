import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, subagentOnly, taskNoteFor, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { loadSaved, SessionStore, trackChoices } from "../src/persist.ts";
import { Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import { FakeBackend, noTs } from "./fake-backend.ts";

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

test("setResearch toggles the primary, tells the page and shows in the snapshot", () => {
	const { session, builder, events } = setup();
	expect(session.snapshot().research).toBe(false);
	session.setResearch(true);
	expect(builder.research).toBe(true);
	expect(session.snapshot().research).toBe(true);
	expect(events).toContainEqual({ type: "info", role: "builder", text: "Research mode on: the builder only reads and answers in the chat. Send /research to go back to building.", setting: "research" });
	const n = events.length;
	session.setResearch(true);
	expect(events).toHaveLength(n);
	session.setResearch(false);
	expect(builder.research).toBe(false);
	expect(events).toContainEqual({ type: "info", role: "builder", text: "Research mode off: the builder can change files again.", setting: "research" });
});

test("a primary without a research mode has no snapshot field and refuses it", async () => {
	const { session } = setup({ builder: { spec: "agy:gemini" }, simplifier: { spec: "agy:gemini" }, research: true });
	expect(session.snapshot().research).toBeUndefined();
	expect((await session.forkSource()).research).toBeUndefined();
	expect(() => session.setResearch(true)).toThrow(/agy:gemini\) has no research mode/);
});

test("setResearch needs an idle primary", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "go");
	expect(() => session.setResearch(true)).toThrow(/busy/);
	await session.stop();
	await running;
	session.setResearch(true);
});

test("in research mode a loop task is a plain chat; the loop itself is refused", async () => {
	const { session, builder, simplifier } = setup({ research: true });
	expect(builder.research).toBe(true);
	await session.startLoop("what does X do?");
	expect(builder.prompts).toEqual(["what does X do?"]);
	expect(simplifier.prompts).toEqual([]);
	await expect(session.startLoop()).rejects.toThrow(/Research mode is on: send \/research/);
	await expect(session.continueLoop()).rejects.toThrow(/Research mode is on: send \/research/);
	await expect(session.chat("builder", "/tag v1")).rejects.toThrow(/Research mode is on/);
});

test("/clear keeps research mode on", async () => {
	const { session, builder } = setup({ research: true });
	await session.chat("builder", "/clear");
	expect(builder.resets).toBe(1);
	expect(session.snapshot().research).toBe(true);
});

test("switching the primary to a backend without research turns it off and says so", async () => {
	const { session, events, created } = setup({ research: true });
	await session.setModel("builder", "agy:gemini");
	expect(session.snapshot().research).toBeUndefined();
	expect(events.some((e) => e.type === "info" && /research mode was turned off/.test(e.text))).toBe(true);
	await session.setModel("builder", "claude:opus");
	expect(created.at(-1)!.research).toBe(false);
});

test("a fork carries research mode while it is on", async () => {
	const { session } = setup({ research: true });
	expect((await session.forkSource()).research).toBe(true);
	session.setResearch(false);
	expect((await session.forkSource()).research).toBeUndefined();
});

test("switching the primary's model within its kind keeps research mode", async () => {
	const { session, builder } = setup({ research: true });
	await session.setModel("builder", "claude:sonnet");
	expect(builder.research).toBe(true);
	expect(session.snapshot().research).toBe(true);
});

test("setResearch is refused during a loop, but allowed while only the simplifier chats", async () => {
	const { session, builder, simplifier } = setup();
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (session.snapshot().roles.simplifier?.turn === undefined) await Bun.sleep(1);
	expect(() => session.setResearch(true)).toThrow(/loop is running/);
	await session.stop();
	await loop;
	simplifier.replies = ["hang"];
	const side = session.chat("simplifier", "look");
	session.setResearch(true);
	expect(builder.research).toBe(true);
	await session.stop();
	await side;
});

test("a stopped loop can't be continued in research mode, so Continue loop isn't offered", async () => {
	const { session, simplifier } = setup();
	simplifier.replies = ["hang"];
	const loop = session.startLoop("make it");
	while (session.snapshot().roles.simplifier?.turn === undefined) await Bun.sleep(1);
	await session.stop();
	await loop;
	expect(session.snapshot().canContinueLoop).toBe(true);
	session.setResearch(true);
	expect(session.snapshot().canContinueLoop).toBe(false);
	session.setResearch(false);
	expect(session.snapshot().canContinueLoop).toBe(true);
});

test("a chat flagged research turns research mode on before it runs, or refuses both", async () => {
	const { session, builder, simplifier } = setup();
	await expect(session.chat("builder", "/tag v1", undefined, { research: true })).rejects.toThrow(/\/tag is unavailable in research mode/);
	await expect(session.chat("simplifier", "q", undefined, { research: true })).rejects.toThrow(/builder's composer only/);
	expect(session.snapshot().research).toBe(false);
	builder.replies = ["hang"];
	const running = session.chat("builder", "build");
	await expect(session.chat("builder", "q", undefined, { research: true })).rejects.toThrow(/busy/);
	expect(session.snapshot().research).toBe(false);
	await session.stop();
	await running;
	await session.chat("builder", "what does X do?", undefined, { research: true });
	expect(session.snapshot().research).toBe(true);
	expect(builder.prompts.at(-1)).toBe("what does X do?");
	expect(simplifier.prompts).toEqual([]);
	// Already on: the flag changes nothing.
	await session.chat("builder", "and Y?", undefined, { research: true });
	expect(session.snapshot().research).toBe(true);
});

test("in research mode, editing a message that started a loop resends it as a plain chat", async () => {
	class Rewind extends FakeBackend {
		checkpoint() {
			return String(this.prompts.length);
		}
		async rewind(cp: string) {
			this.prompts.splice(Number(cp));
		}
	}
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new Rewind(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	builder.replies = ["Built.", "Committed."];
	simplifier.replies = ["NO_SUGGESTIONS"];
	await session.startLoop("make it");
	const sent = session.history().find((e) => e.type === "user" && e.text === "make it");
	if (sent?.type !== "user" || sent.source !== "chat" || !sent.mid || !sent.loop) throw new Error("the loop message is not editable");
	expect(simplifier.prompts).toHaveLength(1);
	session.setResearch(true);
	await session.edit("builder", sent.mid, "what did you make?");
	// The loop's part is taken back (both roles rewound) and no new loop runs: one plain builder turn.
	expect(builder.prompts).toEqual(["what did you make?"]);
	expect(simplifier.prompts).toEqual([]);
	expect(session.history().some((e) => e.type === "phase")).toBe(false);
});

// --- persistence ---

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("research is saved while on, omitted when off, and not reported as a workspace preference", () => {
	const dir = mkdtempSync(join(tmpdir(), "research-test-"));
	dirs.push(dir);
	const { session } = setup();
	const store = new SessionStore({ id: "r1", cwd: "/tmp/x", rounds: 1, finish: "multi", roles: { builder: { spec: "claude:opus", sessionId: "s" }, simplifier: { spec: "agy:gemini" } } }, dir);
	const prefs: object[] = [];
	trackChoices(session, store, (p) => prefs.push(p));
	expect(loadSaved("r1", dir).research).toBeUndefined();
	session.setResearch(true);
	expect(loadSaved("r1", dir).research).toBe(true);
	// Toggling research changes no workspace preference, so the folder's saved ones aren't rewritten.
	expect(prefs).toEqual([]);
	session.setResearch(false);
	expect("research" in loadSaved("r1", dir)).toBe(false);
});

// --- Claude backend ---

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false, readOnlySandbox: false };
const appendOf = (o: Options) => (o.systemPrompt as { append?: string }).append ?? "";

test("research mode gives the builder read-only tools, web access and researcher subagents", () => {
	const probe = new Probe({ ...base, waitForPeers: async () => ({ text: "" }) as never, askQuestion: async () => undefined });
	expect(probe.options().agents?.implementer).toBeDefined();
	probe.setResearch?.(true);
	const o = probe.options();
	expect(o.tools).toEqual(["Read", "Grep", "Glob", "Bash", "WebSearch", "WebFetch", "AskUserQuestion", "Agent"]);
	expect(Object.keys(o.agents ?? {})).toEqual(["researcher"]);
	expect(o.agents!.researcher!.tools).toEqual(["Read", "Grep", "Glob", "Bash", "WebSearch", "WebFetch"]);
	expect(o.mcpServers?.["wait"]).toBeUndefined();
	const hooks = o.hooks!.PreToolUse!;
	expect(hooks.some((m) => m.matcher === "Bash")).toBe(true);
	expect(hooks.find((m) => m.matcher === "^(Agent|Task)$")).toBeDefined();
	expect(appendOf(o)).toContain("research mode");
	expect(appendOf(o)).toContain("Always print your full answer in the chat reply");
	expect(appendOf(o)).toContain("`researcher` subagents run in the foreground");
	expect(appendOf(o)).not.toContain("delegate the implementation");
	probe.setResearch?.(false);
	const back = probe.options();
	expect(back.tools).toBeUndefined();
	expect(Object.keys(back.agents ?? {})).toEqual(["implementer"]);
});

test("research mode honours readOnlyBash false and starts from the option; read-only backends have no setResearch", () => {
	const o = new Probe({ ...base, research: true, readOnlyBash: false }).options();
	expect(o.tools).toEqual(["Read", "Grep", "Glob", "WebSearch", "WebFetch", "AskUserQuestion", "Agent"]);
	expect(o.agents!.researcher!.tools).toEqual(["Read", "Grep", "Glob", "WebSearch", "WebFetch"]);
	expect(o.hooks?.PreToolUse?.some((m) => m.matcher === "Bash")).toBeFalsy();
	expect(new Probe({ ...base, readOnly: true }).setResearch).toBeUndefined();
	expect(new Probe({ ...base, side: true }).setResearch).toBeUndefined();
	const ro = new Probe({ ...base, readOnly: true, research: true }).options();
	expect(Object.keys(ro.agents ?? {})).toEqual(["reviewer"]);
});

test("research mode runs Bash in the read-only sandbox when it is on", () => {
	const o = new Probe({ ...base, research: true, readOnlySandbox: true }).options();
	expect(o.sandbox).toBeDefined();
	expect(o.agents!.researcher!.prompt).toContain("Bash runs in a read-only sandbox");
	expect(appendOf(o)).toContain("Bash runs in a read-only sandbox: you may run any command");
	expect(new Probe({ ...base, research: true }).options().sandbox).toBeUndefined();
});

test("the research hook allows only researcher subagents, run in the foreground", async () => {
	const hook = subagentOnly("researcher");
	const call = (subagent_type?: string, extra: Record<string, unknown> = {}) =>
		hook({ tool_input: { subagent_type, ...extra } } as never, undefined, { signal: new AbortController().signal });
	expect(await call("researcher", { prompt: "p", run_in_background: true })).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { subagent_type: "researcher", prompt: "p", run_in_background: false } },
	});
	for (const t of ["implementer", "general-purpose", undefined]) {
		const out = (await call(t)) as { hookSpecificOutput: { permissionDecision: string } };
		expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
	}
});

test("the research task note replaces the builder's, an explicit one still wins", () => {
	expect(taskNoteFor({ readOnly: false, research: true })).toContain("question to investigate");
	expect(taskNoteFor({ readOnly: false })).toContain("is a task");
	expect(taskNoteFor({ readOnly: false, research: true, taskNote: "mine" })).toBe("mine");
	expect(taskNoteFor({ readOnly: false, research: true, taskNote: false })).toBe("");
});

