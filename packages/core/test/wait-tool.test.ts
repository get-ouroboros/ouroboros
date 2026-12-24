import { expect, test } from "bun:test";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent, PeerWaitResult } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { Scripted, result as okResult } from "./scripted-query.ts";
import { WAIT_NOTE, WAIT_TOOL, waitHook, waitResultText, waitTool } from "../src/backends/wait-tool.ts";

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false };
const appendOf = (o: Options) => (o.systemPrompt as { append?: string }).append ?? "";
const noPeers = async () => result({});
const result = (r: Partial<PeerWaitResult>): PeerWaitResult => ({ ended: "idle", finished: [], busy: [], waiting: [], ...r });

test("the builder gets the wait tool, its hook and the note when waitForPeers is given", () => {
	const o = new Probe({ ...base, waitForPeers: noPeers }).options();
	expect(o.mcpServers?.sessions).toBeDefined();
	expect(o.hooks?.PreToolUse?.find((m) => m.matcher === WAIT_TOOL)?.hooks).toHaveLength(1);
	expect(appendOf(o)).toContain(WAIT_NOTE);
	const none = new Probe(base).options();
	expect(none.mcpServers?.sessions).toBeUndefined();
	expect(appendOf(none)).not.toContain(WAIT_NOTE);
});

test("the tool requires a non-empty sessions list, and the note and description say to name them", () => {
	const shape = waitTool(noPeers).inputSchema as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
	expect(shape.sessions!.safeParse(["a"]).success).toBe(true);
	expect(shape.sessions!.safeParse([]).success).toBe(false);
	expect(shape.sessions!.safeParse(undefined).success).toBe(false);
	expect(WAIT_NOTE).toContain("ids of the sessions you need");
});

test("the note, description and a failed call's text say the tool is not for the agent's own work or made-up ids", async () => {
	const description = (waitTool(noPeers) as { description: string }).description;
	for (const text of [WAIT_NOTE, description]) {
		expect(text).toContain("never call it for your own subagents, background commands");
		expect(text).toContain("end your turn");
	}
	const r = await call(async () => { throw new Error('No session with id "none".'); }, { sessions: ["none"] });
	expect(r.content[0]!.text).toContain('No session with id "none".');
	expect(r.content[0]!.text).toContain("never with your own session or an id the peer note doesn't list");
});

test("the note and description say to do the agent's own work before waiting", () => {
	for (const text of [WAIT_NOTE, (waitTool(noPeers) as { description: string }).description]) expect(text).toContain("do your own work first");
});

test("read-only and side backends never get the wait tool", () => {
	const waitForPeers = noPeers;
	for (const o of [new Probe({ ...base, readOnly: true, waitForPeers }).options(), new Probe({ ...base, readOnly: true, side: true, waitForPeers }).options()]) {
		expect(o.mcpServers?.sessions).toBeUndefined();
		expect(o.hooks?.PreToolUse?.some((m) => m.matcher === WAIT_TOOL)).toBeFalsy();
		expect(appendOf(o)).not.toContain(WAIT_NOTE);
	}
});

test("result texts", () => {
	expect(waitResultText(result({}), 10)).toBe("None of the sessions you named is busy; go ahead.");
	expect(waitResultText(result({ finished: ["a", "b"] }), 10)).toBe("The sessions you waited on are done: a, b.");
	expect(waitResultText(result({ finished: ["a"], waiting: ["w"] }), 10)).toBe(
		"The sessions you waited on are done: a. These sessions started waiting after you and will wait for your session to finish: w.",
	);
	// A peer that started waiting behind this session is not reported as done.
	expect(waitResultText(result({ waiting: ["w"] }), 10)).toBe("Go ahead. These sessions started waiting after you and will wait for your session to finish: w.");
	expect(waitResultText(result({ ended: "timeout", busy: ["a"] }), 5)).toBe("Still busy after 5 minutes: a. Carry on, or call wait_for_sessions again.");
	expect(waitResultText(result({ ended: "aborted" }), 5)).toBe("The wait was cancelled.");
});

/** The hook's decision for a wait call with these hook input fields. */
const decision = async (input: object) =>
	((await waitHook({ hook_event_name: "PreToolUse", tool_name: WAIT_TOOL, tool_input: {}, ...input } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string } })
		.hookSpecificOutput.permissionDecision;

test("the hook approves the session agent's calls and denies a subagent's", async () => {
	expect(await decision({})).toBe("allow");
	expect(await decision({ agent_id: "sub1", agent_type: "implementer" })).toBe("deny");
});

const call = (wait: (ids: string[], ms: number, s: AbortSignal) => Promise<PeerWaitResult>, args: { sessions?: string[]; timeout_minutes?: number }, signal?: AbortSignal, extra: object = {}) =>
	waitTool(wait, signal).handler({ sessions: ['x'], ...args } as { sessions: string[]; timeout_minutes: number | undefined; skip_review: boolean | undefined }, extra) as Promise<{ content: { text: string }[]; isError?: boolean }>;

test("the handler clamps the timeout, forwards aborts and reports errors", async () => {
	let ms = 0;
	let sig!: AbortSignal;
	let ids: string[] = [];
	const wait = async (n: string[], m: number, s: AbortSignal) => ((ids = n), (ms = m), (sig = s), result({ ended: "timeout", busy: ["x"] }));
	expect((await call(wait, {})).content[0]!.text).toContain("after 10 minutes");
	expect(ms).toBe(600_000);
	expect(ids).toEqual(["x"]);
	await call(wait, { sessions: ["A", "B (busy)"] });
	expect(ids).toEqual(["A", "B (busy)"]);
	await call(wait, { timeout_minutes: 500 });
	expect(ms).toBe(3_600_000);
	await call(wait, { timeout_minutes: 0 });
	expect(ms).toBe(60_000);

	const query = new AbortController();
	await call(wait, {}, query.signal);
	expect(sig.aborted).toBe(false);
	query.abort();
	expect(sig.aborted).toBe(true);

	const own = new AbortController();
	await call(wait, {}, undefined, { signal: own.signal });
	own.abort();
	expect(sig.aborted).toBe(true);

	const r = await call(async () => { throw new Error("boom"); }, {});
	expect(r.isError).toBe(true);
	expect(r.content[0]!.text).toContain("boom");
});

const reportingWait = async (_n: string[], _ms: number, _s: AbortSignal, onPending?: (p: string[]) => void) => (onPending?.(["x", "y"]), result({}));

const runReporting = (extra: object, onPending?: (id: string, p: string[]) => void) =>
	waitTool(reportingWait, undefined, onPending).handler({ sessions: ["x"] } as { sessions: string[]; timeout_minutes: number | undefined; skip_review: boolean | undefined }, extra as never);

test("the handler passes the tool use id from extra._meta to onPending", async () => {
	const seen: [string, string[]][] = [];
	await runReporting({ _meta: { "claudecode/toolUseId": "toolu_1" } }, (id, p) => seen.push([id, p]));
	expect(seen).toEqual([["toolu_1", ["x", "y"]]]);
	await runReporting({}, (id, p) => seen.push([id, p])); // no id: no callback
	await runReporting({ _meta: { "claudecode/toolUseId": "toolu_2" } }); // no onPending: fine
	expect(seen).toHaveLength(1);
});

// ClaudeBackend wiring: the sessions a wait is held up by show on its tool row.
class Waiter extends Scripted {
	options!: Options;
	protected override startQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options): Query {
		this.options = options;
		return super.startQuery(prompt, options);
	}
}
const toolUse = (id: string, name: string, input: object = {}) => ({ type: "assistant", parent_tool_use_id: null, message: { id: `m-${id}`, model: "claude-opus-5-5", usage: {}, content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, text = "ok") => ({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] } });

/** A builder whose wait_for_sessions blocks until `release()`; `pending` is the onPending the wait was given. */
const waitRig = () => {
	const events: AgentEvent[] = [];
	const rig = {
		events,
		pending: undefined as ((p: string[]) => void) | undefined,
		release: () => {},
		b: undefined as unknown as Waiter,
		turn: undefined as Promise<unknown> | undefined,
		rows: () => events.filter((e): e is Extract<AgentEvent, { type: "tool" }> => e.type === "tool" && e.id === "w1").map((e) => [e.status, e.summary]),
		// The CLI calls the tool through the in-process server, with the tool_use id in extra._meta.
		call: () => {
			type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }>;
			const tools = (rig.b.options.mcpServers!.sessions as unknown as { instance: Record<string, Tools> }).instance["_registeredTools"]!;
			return tools.wait_for_sessions!.handler({ sessions: ["x"] }, { _meta: { "claudecode/toolUseId": "w1" } });
		},
	};
	rig.b = new Waiter({
		waitForPeers: (_n, _ms, _s, onPending) => {
			rig.pending = onPending;
			return new Promise((r) => (rig.release = () => r(result({}))));
		},
	});
	rig.turn = undefined;
	return rig;
};
const tick = () => Bun.sleep(10);

test("a wait reports its pending sessions on its tool row as they change, and its finished row keeps the first list", async () => {
	const r = waitRig();
	r.turn = r.b.send("go", (e) => r.events.push(e));
	await r.b.ready;
	r.b.q!.push(toolUse("w1", WAIT_TOOL));
	await tick();
	const waiting = r.call();
	r.pending!(["A", "B"]);
	expect(r.rows()).toEqual([["started", ""], ["started", "A, B"]]);
	r.pending!(["B"]);
	expect(r.rows().at(-1)).toEqual(["started", "B"]);
	r.release();
	await waiting;
	r.b.q!.push(toolResult("w1"), okResult);
	await r.turn;
	expect(r.rows().at(-1)).toEqual(["completed", "A, B"]);
	expect(r.events.find((e) => e.type === "tool" && e.id === "w1")).toMatchObject({ name: "Wait for sessions" });
});

test("pending sessions reported before the tool_use block arrives show on its first row, and the first list on its last", async () => {
	const r = waitRig();
	r.turn = r.b.send("go", (e) => r.events.push(e));
	await r.b.ready;
	const waiting = r.call();
	r.pending!(["A", "B"]);
	r.pending!(["B"]);
	expect(r.rows()).toEqual([]);
	r.b.q!.push(toolUse("w1", WAIT_TOOL));
	await tick();
	expect(r.rows()).toEqual([["started", "B"]]);
	r.release();
	await waiting;
	r.b.q!.push(toolResult("w1"), okResult);
	await r.turn;
	expect(r.rows().at(-1)).toEqual(["completed", "A, B"]);
});

test("pending sessions reported after the turn ended or was stopped are dropped", async () => {
	const ended = waitRig();
	ended.turn = ended.b.send("go", (e) => ended.events.push(e));
	await ended.b.ready;
	ended.b.q!.push(toolUse("w1", WAIT_TOOL));
	await tick();
	const waiting = ended.call();
	ended.b.q!.push(toolResult("w1"), okResult);
	await ended.turn;
	const before = ended.events.length;
	ended.pending!(["A"]);
	expect(ended.events).toHaveLength(before);
	ended.release();
	await waiting;

	const stopped = waitRig();
	stopped.turn = stopped.b.send("go", (e) => stopped.events.push(e)).catch(() => {});
	await stopped.b.ready;
	stopped.b.q!.push(toolUse("w1", WAIT_TOOL));
	await tick();
	const waiting2 = stopped.call();
	await stopped.b.interrupt();
	await tick();
	const n = stopped.events.length;
	stopped.pending!(["A"]);
	expect(stopped.events).toHaveLength(n);
	stopped.release();
	await waiting2;
	stopped.b.q!.push(okResult);
	await stopped.turn;
});

test("the tool passes skip_review through to the wait", async () => {
	const seen: unknown[] = [];
	const t = waitTool(async (_s, _ms, _sig, _p, opts) => (seen.push(opts), result({})));
	const shape = t.inputSchema as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
	expect(shape.skip_review!.safeParse(true).success).toBe(true);
	expect(shape.skip_review!.safeParse(undefined).success).toBe(true);
	await t.handler({ sessions: ["x"], skip_review: true, timeout_minutes: undefined }, {});
	await t.handler({ sessions: ["x"], skip_review: undefined, timeout_minutes: undefined }, {});
	expect(seen).toEqual([{ skipReview: true }, undefined]);
});
