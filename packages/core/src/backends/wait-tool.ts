// The "sessions" MCP server: wait_for_sessions (the builder waits until the sessions whose ids it gives, working in
// overlapping directories, are idle) and send_message (it messages another session, once the user approves it).

import { createSdkMcpServer, tool, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { toolUseIdOf } from "./tool-callers.ts";
import type { BackendOptions, PeerWaitResult } from "@get-ouroboros/ouroboros-protocol/types";

export const WAIT_SERVER = "sessions";
export const WAIT_TOOL = `mcp__${WAIT_SERVER}__wait_for_sessions`;
export const MESSAGE_TOOL = `mcp__${WAIT_SERVER}__send_message`;
/** Agents mistake wait_for_sessions for a way to wait on their own subagents or background commands, and call it with
 *  their own session or a made-up id ("none", "placeholder"): said in the note, the description and a failed call's
 *  result. */
const ONLY_PEERS =
	"wait_for_sessions only waits for other sessions listed in the peer note: never call it for your own subagents, background commands or anything else " +
	"you started (they notify you when they finish; to wait for them, end your turn), and never with your own session " +
	"or an id the peer note doesn't list.";

/** Agents also wait as soon as they see a peer on the same files, before doing the work that doesn't depend on it. */
const OWN_WORK_FIRST =
	"Waiting blocks your whole turn, so do your own work first: read the code, plan, and make every change that doesn't touch files the other " +
	"session is changing (new modules, their tests, other files). Wait only once nothing is left that you can do without its result. ";

/** Appended to the system prompt when the tool is on. */
export const WAIT_NOTE =
	"Other agent sessions may be working in the same directory; the peer note in your prompt lists them. When you need " +
	"some of them to finish first (before running the whole test suite, committing, or editing files they are likely " +
	"changing), call the `wait_for_sessions` tool, giving the ids of the sessions you need to finish (as the peer note lists them), " +
	"rather than polling with sleep. " +
	OWN_WORK_FIRST +
	ONLY_PEERS;

const DEFAULT_WAIT_MINUTES = 10;
const MIN_WAIT_MINUTES = 1;
const MAX_WAIT_MINUTES = 60;

const DESCRIPTION =
	"Wait until the ouroboros sessions with the given ids, working in this directory (or one overlapping it), are idle, then return. " +
	"Give the ids of the sessions whose work you need finished, as the peer note lists them. Use it before running the whole test " +
	"suite, committing, or touching files another session is editing, instead of polling with sleep. Returns at once " +
	"when none of them is busy. With skip_review, a session whose only working agent is its reviewer (which can't edit files) counts as done. " +
	OWN_WORK_FIRST +
	ONLY_PEERS;

const shape = {
	sessions: z
		.array(z.string())
		.min(1)
		.describe(
			"The ids of the sessions to wait for, as the peer note lists them (`id: …` in the parentheses). List only the sessions whose work you need finished.",
		),
	skip_review: z
		.boolean()
		.optional()
		.describe("true: don't wait for a session whose only working agent is its reviewer (which can't edit files); it counts as done. Default false."),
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
			return { content: [{ type: "text", text: waitResultText(await wait(args.sessions, minutes * 60_000, combined, id && onPending ? (p) => onPending(id, p) : undefined, args.skip_review ? { skipReview: true } : undefined), minutes) }] };
		} catch (e) {
			return { content: [{ type: "text", text: `Could not wait for sessions: ${e instanceof Error ? e.message : String(e)} ${ONLY_PEERS}` }], isError: true };
		}
	});
}

/** Appended to the system prompt when the send_message tool is on. */
export const MESSAGE_NOTE =
	"The other agent sessions listed in the peer note in your prompt can be messaged with the `send_message` tool, to coordinate " +
	"(ask a question, hand over information, tell them you are done with shared files). The user must approve each message before " +
	"it is delivered. Don't use it for things the user should decide, and keep each message self-contained: the other session " +
	"has not seen your conversation. Any reply arrives as a message from that session.";

const MESSAGE_DESCRIPTION =
	"Send a message to another ouroboros session, as listed in the peer note, to coordinate with it: ask a question, hand over " +
	"information, or tell it you are done with shared files. The user must approve each message before it is delivered, and the call " +
	"returns once they have answered. Don't use it for things the user should decide. Write the message so it is self-contained: " +
	"the other session has not seen your conversation. Any reply arrives as a message from that session.";

const messageShape = {
	session: z.string().describe("The id of the session to message, as the peer note lists it (`id: …` in the parentheses)."),
	message: z.string().describe("The message, self-contained: what you need from the session or what it should know."),
};

type Send = NonNullable<BackendOptions["sendToPeer"]>;

/** The tool definition. */
export function messageTool(send: Send) {
	return tool("send_message", MESSAGE_DESCRIPTION, messageShape, async (args) => {
		const message = args.message.trim();
		if (!message) return { content: [{ type: "text", text: "The message is empty." }], isError: true };
		try {
			return { content: [{ type: "text", text: await send(args.session.trim(), message) }] };
		} catch (e) {
			return { content: [{ type: "text", text: `Could not send the message: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
		}
	});
}

/** An in-process MCP server named WAIT_SERVER ("sessions") holding the session tools that are on: wait_for_sessions
 *  with `wait` (`signal` and `onPending` as for waitTool), send_message with `send`. Never deferred behind tool search;
 *  build one per query. Its call timeout is just above the longest wait, so the wait tool's own timeout always answers
 *  first. */
export const sessionsServer = (o: { wait?: Wait; signal?: AbortSignal; onPending?: OnPending; send?: Send }) =>
	createSdkMcpServer({
		name: WAIT_SERVER,
		version: "1.0.0",
		alwaysLoad: true,
		timeout: MAX_WAIT_MINUTES * 60_000 + 30_000,
		tools: [...(o.wait ? [waitTool(o.wait, o.signal, o.onPending)] : []), ...(o.send ? [messageTool(o.send)] : [])],
	});

/** A PreToolUse hook that approves the session agent's calls, so the SDK asks nothing itself, and denies a subagent's
 *  with `reason`. */
const mainAgentOnly =
	(reason: string): HookCallback =>
	async (h) => ({
		hookSpecificOutput: (h as { agent_id?: unknown }).agent_id
			? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
			: { hookEventName: "PreToolUse", permissionDecision: "allow" },
	});

/** The PreToolUse hook for WAIT_TOOL (register with that matcher): denies a subagent's calls, since a subagent's wait
 *  would mark the whole session as waiting while its other agents keep working. */
export const waitHook = mainAgentOnly(
	"Only the session's main agent may wait for other sessions; leave the wait to it. To wait for something you started yourself (a background command), use your own tools.",
);

/** The PreToolUse hook for MESSAGE_TOOL: the user's approval is asked inside the tool; a subagent's calls are denied. */
export const messageHook = mainAgentOnly("Only the session's main agent may message other sessions; mention it in your report instead.");
