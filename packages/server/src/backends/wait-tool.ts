// The wait_for_sessions MCP tool: the builder waits until the sessions whose ids it gives, working in overlapping directories, are idle.

import { createSdkMcpServer, tool, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { toolUseIdOf } from "./tool-callers.ts";
import type { BackendOptions, PeerWaitResult } from "@get-ouroboros/ouroboros-protocol/types";

export const WAIT_SERVER = "sessions";
export const WAIT_TOOL = `mcp__${WAIT_SERVER}__wait_for_sessions`;
/** Appended to the system prompt when the tool is on. */
export const WAIT_NOTE =
	"Other agent sessions may be working in the same directory; the peer note in your prompt lists them. When you need " +
	"some of them to finish first (before running the whole test suite, committing, or editing files they are likely " +
	"changing), call the `wait_for_sessions` tool, giving the ids of the sessions you need to finish (as the peer note lists them), " +
	"rather than polling with sleep.";

const DEFAULT_WAIT_MINUTES = 10;
const MIN_WAIT_MINUTES = 1;
const MAX_WAIT_MINUTES = 60;

const DESCRIPTION =
	"Wait until the ouroboros sessions with the given ids, working in this directory (or one overlapping it), are idle, then return. " +
	"Give the ids of the sessions whose work you need finished, as the peer note lists them. Use it before running the whole test " +
	"suite, committing, or touching files another session is editing, instead of polling with sleep. Returns at once " +
	"when none of them is busy.";

const shape = {
	sessions: z
		.array(z.string())
		.min(1)
		.describe(
			"The ids of the sessions to wait for, as the peer note lists them (`id: …` in the parentheses). List only the sessions whose work you need finished.",
		),
	timeout_minutes: z
		.number()
		.optional()
		.describe(`Longest wait in minutes (default ${DEFAULT_WAIT_MINUTES}, between ${MIN_WAIT_MINUTES} and ${MAX_WAIT_MINUTES})`),
};

const clampMinutes = (m: number | undefined) =>
	typeof m === "number" && Number.isFinite(m) ? Math.min(MAX_WAIT_MINUTES, Math.max(MIN_WAIT_MINUTES, m)) : DEFAULT_WAIT_MINUTES;

/** The text the agent gets for a finished wait. */
export function waitResultText(r: PeerWaitResult, minutes: number): string {
	if (r.ended === "aborted") return "The wait was cancelled.";
	const waiting = r.waiting.length ? `These sessions started waiting after you and will wait for your session to finish: ${r.waiting.join(", ")}.` : "";
	const parts =
		r.ended === "timeout"
			? [`Still busy after ${minutes} minutes: ${r.busy.join(", ")}. Carry on, or call wait_for_sessions again.`, waiting]
			: r.finished.length
				? [`The sessions you waited on are done: ${r.finished.join(", ")}.`, waiting]
				: [waiting ? "Go ahead." : "None of the sessions you named is busy; go ahead.", waiting];
	return parts.filter(Boolean).join(" ");
}

type Wait = NonNullable<BackendOptions["waitForPeers"]>;
/** Told which sessions the call with this tool_use id is waiting on (see BackendOptions.waitForPeers). */
type OnPending = (toolUseId: string, pending: string[]) => void;

/** The tool definition. `signal` ends every wait it runs (the backend aborts it when the turn stops or ends); the
 *  call's own signal, when the SDK gives one, ends that call's wait. */
export function waitTool(wait: Wait, signal?: AbortSignal, onPending?: OnPending) {
	return tool("wait_for_sessions", DESCRIPTION, shape, async (args, extra) => {
		const minutes = clampMinutes(args.timeout_minutes);
		const own = (extra as { signal?: unknown } | null | undefined)?.signal;
		const signals = [signal, own instanceof AbortSignal ? own : undefined].filter((s): s is AbortSignal => !!s);
		const combined = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
		const id = toolUseIdOf(extra);
		try {
			return { content: [{ type: "text", text: waitResultText(await wait(args.sessions, minutes * 60_000, combined, id && onPending ? (p) => onPending(id, p) : undefined), minutes) }] };
		} catch (e) {
			return { content: [{ type: "text", text: `Could not wait for sessions: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
		}
	});
}

/** An in-process MCP server holding the wait tool, never deferred behind tool search. Build one per query. Its call
 *  timeout is just above the longest wait, so the tool's own timeout always answers first. */
export const waitServer = (wait: Wait, signal?: AbortSignal, onPending?: OnPending) =>
	createSdkMcpServer({ name: WAIT_SERVER, version: "1.0.0", alwaysLoad: true, timeout: MAX_WAIT_MINUTES * 60_000 + 30_000, tools: [waitTool(wait, signal, onPending)] });

/** The PreToolUse hook for WAIT_TOOL (register with that matcher): approves the session agent's calls and denies a
 *  subagent's, since a subagent's wait would mark the whole session as waiting while its other agents keep working. */
export const waitHook: HookCallback = async (h) => ({
	hookSpecificOutput: (h as { agent_id?: unknown }).agent_id
		? {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: "Only the session's main agent may wait for other sessions; leave the wait to it.",
			}
		: { hookEventName: "PreToolUse", permissionDecision: "allow" },
});
