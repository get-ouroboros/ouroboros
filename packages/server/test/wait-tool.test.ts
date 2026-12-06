import { expect, test } from "bun:test";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { PeerWaitResult } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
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

test("read-only and side backends never get the wait tool", () => {
	const waitForPeers = noPeers;
	for (const o of [new Probe({ ...base, readOnly: true, waitForPeers }).options(), new Probe({ ...base, readOnly: true, side: true, waitForPeers }).options()]) {
		expect(o.mcpServers?.sessions).toBeUndefined();
		expect(o.hooks?.PreToolUse?.some((m) => m.matcher === WAIT_TOOL)).toBeFalsy();
		expect(appendOf(o)).not.toContain(WAIT_NOTE);
	}
});

test("result texts", () => {
	expect(waitResultText(result({}), 10)).toBe("No other sessions are busy; go ahead.");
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

const call = (wait: (ms: number, s: AbortSignal) => Promise<PeerWaitResult>, args: { timeout_minutes?: number }, signal?: AbortSignal, extra: object = {}) =>
	waitTool(wait, signal).handler(args as { timeout_minutes: number | undefined }, extra) as Promise<{ content: { text: string }[]; isError?: boolean }>;

test("the handler clamps the timeout, forwards aborts and reports errors", async () => {
	let ms = 0;
	let sig!: AbortSignal;
	const wait = async (m: number, s: AbortSignal) => ((ms = m), (sig = s), result({ ended: "timeout", busy: ["x"] }));
	expect((await call(wait, {})).content[0]!.text).toContain("after 10 minutes");
	expect(ms).toBe(600_000);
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
