import { expect, test } from "bun:test";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { MESSAGE_NOTE, MESSAGE_TOOL, messageHook, messageTool } from "../src/backends/wait-tool.ts";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import { SessionManager } from "../src/sessions.ts";
import { FakeBackend } from "./fake-backend.ts";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

const builders = new Map<string, FakeBackend>();
const mk = (key: string, id: string, peers: () => string | undefined, cwd: string) =>
	new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			if (o.role === "builder") builders.set(key, b);
			return b;
		},
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		generateTitle: async (t) => t,
		peers,
	});
const setup = (tag: string) => {
	const m = new SessionManager((id, peers, cwd = "/w/repo") => mk(`${tag}-${id}`, id, peers, cwd));
	const a = m.add("a", undefined, undefined, undefined, "u1");
	const b = m.add("b", undefined, "/elsewhere", undefined, "u1");
	const x = m.add("x", undefined, undefined, undefined, "u2");
	const events: SessionEvent[] = [];
	b.session.subscribe((e) => events.push(e));
	return { m, a, b, x, events, bb: builders.get(`${tag}-b`)! };
};
const yes = async () => true;

test("an unknown, own or other owner's id rejects without asking", async () => {
	const { m } = setup("t1");
	let asked = 0;
	const ask = async () => (asked++, true);
	for (const to of ["nope", "a", "x"]) await expect(m.sendMessage("a", to, "hi", ask)).rejects.toThrow(/No other session with id .*Other sessions: .*\(id: b/);
	expect(asked).toBe(0);
	await m.closeAll();
});

test("a declined message is not delivered", async () => {
	const { m, bb } = setup("t2");
	const r = await m.sendMessage("a", "b", "hi", async () => false);
	expect(r).toStartWith("The user declined");
	expect(bb.prompts).toEqual([]);
	await m.closeAll();
});

test("an approved message starts a turn on an idle session with the wrapped prompt", async () => {
	const { m, b, events, bb } = setup("t3");
	let asked: unknown;
	const r = await m.sendMessage("a", "b", "please stop editing foo.ts", async (to, text) => ((asked = [to, text]), true));
	expect(asked).toEqual([{ id: "b", label: "Untitled session (in /elsewhere)" }, "please stop editing foo.ts"]);
	expect(r).toBe("Delivered to Untitled session (in /elsewhere); it was idle and has started a turn on it. Any reply arrives as a message from that session.");
	await Bun.sleep(10);
	expect(bb.prompts[0]).toContain('This message comes from another agent session, "Untitled session (in /w/repo)" (id: a)');
	expect(bb.prompts[0]).toEndWith("</system-reminder>\n\nplease stop editing foo.ts");
	const e = events.find((x) => x.type === "user" && x.source === "peer");
	expect(e).toMatchObject({ role: "builder", text: "please stop editing foo.ts", source: "peer", from: { id: "a" } });
	void b;
	await m.closeAll();
});

test("a busy session gets a steer carrying the sender", async () => {
	const { m, b, events, bb } = setup("t4");
	bb.replies = ["hang"];
	const run = b.session.chat("builder", "work");
	await Bun.sleep(5);
	const r = await m.sendMessage("a", "b", "fyi", yes);
	expect(r).toContain("during its running turn");
	expect(bb.steered[0]).toEndWith("\n\nfyi");
	expect(events.find((x) => x.type === "user" && x.source === "steer")).toMatchObject({ text: "fyi", queued: false, from: { id: "a" } });
	bb.canSteer = false;
	expect(await m.sendMessage("a", "b", "again", yes)).toContain("will see it at its next step");
	await b.session.stop();
	await run;
	await m.closeAll();
});

test("a queued message reaches the next turn without a 'Note from the user' head", async () => {
	const { m, b, bb } = setup("t6");
	let finish!: () => void;
	bb.replies = [() => new Promise((r) => (finish = () => r({ text: "done", stopReason: "end_turn" })))];
	bb.canSteer = false;
	const run = b.session.chat("builder", "work");
	await Bun.sleep(5);
	expect(await m.sendMessage("a", "b", "fyi", yes)).toContain("will see it at its next step");
	finish();
	await run;
	await Bun.sleep(10);
	expect(bb.prompts[1]).toContain("This message comes from another agent session");
	expect(bb.prompts[1]).not.toContain("Note from the user");
	await m.closeAll();
});

test("a turn that ends while the steer is offered starts the next one without blocking the sender", async () => {
	const { m, b, bb } = setup("t7");
	let finish!: () => void;
	bb.replies = [() => new Promise((r) => (finish = () => r({ text: "done", stopReason: "end_turn" }))), "hang"];
	bb.steer = async () => (finish(), await Bun.sleep(5), false);
	const run = b.session.chat("builder", "work");
	await Bun.sleep(5);
	expect(await m.sendMessage("a", "b", "fyi", yes)).toContain("has started a turn on it");
	await run;
	await Bun.sleep(5);
	expect(bb.prompts[1]).toContain("This message comes from another agent session");
	await b.session.stop();
	await m.closeAll();
});

test("a message approved during /clear is delivered once the reset ends", async () => {
	const { m, b, bb } = setup("t8");
	let release!: () => void;
	bb.resetGate = new Promise<void>((r) => (release = r));
	const reset = b.session.reset("builder");
	const sent = m.sendMessage("a", "b", "fyi", yes);
	await Bun.sleep(5);
	release();
	await reset;
	expect(await sent).toContain("has started a turn on it");
	await Bun.sleep(10);
	expect(bb.prompts[0]).toContain("This message comes from another agent session");
	await m.closeAll();
});

test("a session closed while the user decides rejects", async () => {
	const { m } = setup("t5");
	await expect(m.sendMessage("a", "b", "hi", async () => (await m.close("b"), true))).rejects.toThrow(/was closed/);
	await m.closeAll();
});

test("the tool reports empty messages and errors, and returns the result text", async () => {
	const call = (send: (s: string, m: string) => Promise<string>, message: string) =>
		messageTool(send).handler({ session: " b ", message }, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;
	expect((await call(async () => "x", "  ")).isError).toBe(true);
	const bad = await call(async () => Promise.reject(new Error("No session")), "hi");
	expect(bad).toMatchObject({ isError: true });
	expect(bad.content[0]!.text).toContain("No session");
	let got: string[] = [];
	const ok = await call(async (s, m) => ((got = [s, m]), "sent"), " hi ");
	expect(ok.content[0]!.text).toBe("sent");
	expect(got).toEqual(["b", "hi"]);
});

test("the hook allows the main agent and denies subagents", async () => {
	const d = async (input: object) =>
		((await messageHook({ hook_event_name: "PreToolUse", tool_name: MESSAGE_TOOL, tool_input: {}, ...input } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
	expect(await d({})).toBe("allow");
	expect(await d({ agent_id: "s1" })).toBe("deny");
});

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false };
const append = (o: Options) => (o.systemPrompt as { append?: string }).append ?? "";

test("the sessions server holds the tools that are on, and read-only agents get none", () => {
	const send = async () => "";
	const wait = async () => ({ ended: "idle" as const, finished: [], busy: [], waiting: [] });
	const only = new Probe({ ...base, sendToPeer: send }).options();
	expect(only.mcpServers?.sessions).toBeDefined();
	expect(only.hooks?.PreToolUse?.some((h) => h.matcher === MESSAGE_TOOL)).toBe(true);
	expect(append(only)).toContain(MESSAGE_NOTE);
	const both = new Probe({ ...base, sendToPeer: send, waitForPeers: wait }).options();
	expect(Object.keys(both.mcpServers ?? {}).filter((k) => k === "sessions")).toHaveLength(1);
	const ro = new Probe({ ...base, readOnly: true, sendToPeer: send }).options();
	expect(ro.mcpServers?.sessions).toBeUndefined();
	expect(append(ro)).not.toContain(MESSAGE_NOTE);
});
