// The submit_feedback MCP tool Claude agents use to report problems with the harness itself.

import { createSdkMcpServer, tool, type HookCallback, type Options, type PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { FEEDBACK_CATEGORIES, type FeedbackInput } from "@zolbooo/ouroboros-protocol/types";

export const FEEDBACK_SERVER = "harness";
export const FEEDBACK_TOOL = `mcp__${FEEDBACK_SERVER}__submit_feedback`;
/** Appended to the system prompt when the tool is on. */
export const FEEDBACK_NOTE =
	"If the harness itself gets in your way (a missing or failing tool, a confusing instruction, permission friction) " +
	"or you see a concrete way to improve it, file it with the `submit_feedback` tool, then carry on with the task. " +
	"Do not file feedback about the user's project.";

const DESCRIPTION =
	"File feedback about the harness you are running in (its tools, prompts, permissions, environment, the " +
	"instructions you were given), not about the user's project or task. Use it when the harness got in your way: a " +
	"tool you needed was missing or failed, an instruction was confusing or contradictory, a permission blocked " +
	"legitimate work, or you see a concrete way the harness could make agents more effective. One entry per distinct " +
	"issue; be specific (name the tool or instruction, what happened, what it cost). Do not include secrets or the " +
	"user's code or personal data. Filing feedback does not interrupt your task: carry on afterwards.";

// No .max(): the store cuts long text rather than failing the call.
const shape = {
	category: z
		.enum(FEEDBACK_CATEGORIES)
		.describe("limitation: something the harness cannot do; bug: something that failed; friction: something that slowed you down; improvement: a concrete idea"),
	title: z.string().describe("One-line summary of the issue"),
	details: z.string().describe("What happened, which tool or instruction was involved, and what it cost you"),
	suggestion: z.string().optional().describe("How the harness could fix or improve this"),
};

/** What `submit` gets: the input, and the call's tool_use id when the CLI sent one (see {@link toolUseIdOf}). */
export type FeedbackSubmit = (input: FeedbackInput, toolUseId?: string) => Promise<string>;

/** The tool; `submit` records the input and returns the text the agent gets back. Never throws: a failed submit
 *  becomes an error result. */
export function feedbackTool(submit: FeedbackSubmit) {
	return tool("submit_feedback", DESCRIPTION, shape, async (args, extra) => {
		try {
			return { content: [{ type: "text", text: await submit(args, toolUseIdOf(extra)) }] };
		} catch (e) {
			return { content: [{ type: "text", text: `Feedback not recorded: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
		}
	});
}

/** An in-process MCP server holding only the tool, never deferred behind tool search. Build one per query. */
export const feedbackServer = (submit: FeedbackSubmit) =>
	createSdkMcpServer({ name: FEEDBACK_SERVER, version: "1.0.0", alwaysLoad: true, tools: [feedbackTool(submit)] });

/** The tool_use id of an MCP tool call, from its handler's `extra`. The SDK types `extra` as unknown; the Claude Code
 *  CLI (2.1.334, bundled with agent SDK 0.3.334) puts the id in the tools/call request's `_meta` under
 *  "claudecode/toolUseId", which the MCP server hands on as `extra._meta`. Undefined when absent. */
export function toolUseIdOf(extra: unknown): string | undefined {
	const meta = (extra as Record<string, Record<string, unknown> | undefined> | null | undefined)?.["_meta"];
	const id = meta?.["claudecode/toolUseId"];
	return typeof id === "string" && id ? id : undefined;
}

/** The subagent that filed an entry: its type and, when known, its model. */
export interface FeedbackSubagent {
	subagent: string;
	subagentModel?: string;
}

const MAX_PENDING = 50; // hooked calls not (yet) handled, e.g. denied ones; the oldest go first
const MAX_MODELS = 200;
const callKey = (i: unknown) => {
	const o = (i && typeof i === "object" ? i : {}) as Record<string, unknown>;
	return JSON.stringify([o.category, o.title, o.details]);
};

/**
 * Works out which agent made each feedback tool call. The tool's handler cannot tell (it runs in this process, with
 * only the input and the tool_use id), so a PreToolUse hook on the tool ({@link hook}) notes each call first: the
 * hook input carries `agent_id` and `agent_type` when the call comes from inside a subagent, and the call's
 * `tool_use_id`. A PreToolUse hook runs before the tool does, so the note is always there by the time the handler
 * asks ({@link subagentOf}); it is matched by tool_use id, or by the input (category, title and details) when the
 * CLI sent no id. The subagent's model is the one its own assistant messages reported ({@link seen}), else its
 * agent definition's model when that names one; "inherit" and no model leave it unset, since the CLI may then use
 * a configured default subagent model rather than the session's.
 */
export class FeedbackCallers {
	private pending: { id: string; key: string; subagent?: string; agentId?: string }[] = [];
	private models = new Map<string, string>(); // agent_id -> the model its replies reported

	/** The PreToolUse hook to register with matcher FEEDBACK_TOOL. It only takes notes: it never allows or denies.
	 *  agent_type alone (without agent_id) is the session's own agent started with --agent, not a subagent. */
	readonly hook: HookCallback = async (h) => {
		const i = h as PreToolUseHookInput;
		if (i.hook_event_name !== "PreToolUse" || i.tool_name !== FEEDBACK_TOOL) return {};
		const sub = i.agent_id ? { subagent: i.agent_type || "subagent", agentId: i.agent_id } : {};
		this.pending.push({ id: i.tool_use_id, key: callKey(i.tool_input), ...sub });
		if (this.pending.length > MAX_PENDING) this.pending.shift();
		return {};
	};

	/** Records the model a subagent's assistant message reported. */
	seen(agentId: string | undefined, model: string | undefined): void {
		if (!agentId || !model || model.startsWith("<")) return; // "<synthetic>": a made-up error message
		this.models.delete(agentId);
		this.models.set(agentId, model);
		if (this.models.size > MAX_MODELS) this.models.delete(this.models.keys().next().value!);
	}

	/** The subagent that made this call, or undefined for the session's own agent or a call no hook noted. Consumes
	 *  the note. `agents`: the query's final agent definitions. */
	subagentOf(input: FeedbackInput, toolUseId: string | undefined, agents: Options["agents"]): FeedbackSubagent | undefined {
		let at = toolUseId ? this.pending.findIndex((p) => p.id === toolUseId) : -1;
		if (at < 0) {
			const key = callKey(input);
			at = this.pending.findIndex((p) => p.key === key);
		}
		if (at < 0) return undefined;
		const { subagent, agentId } = this.pending.splice(at, 1)[0]!;
		if (!subagent) return undefined;
		const own = agents?.[subagent]?.model;
		const model = (agentId && this.models.get(agentId)) || (own && own !== "inherit" ? own : undefined);
		return { subagent, ...(model && { subagentModel: model }) };
	}
}
