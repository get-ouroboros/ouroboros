// The suggest_new_session MCP tool: an agent offers the user a button that starts a new session with a prompt.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

export const SUGGEST_SERVER = "chat";
export const SUGGEST_TOOL = `mcp__${SUGGEST_SERVER}__suggest_new_session`;
/** Appended to the system prompt when the tool is on, by role. */
export const SUGGEST_NOTES = {
	builder:
		"If the user brings up work unrelated to the current task, or you notice a worthwhile follow-up outside its scope, " +
		"you may call `suggest_new_session` with a self-contained prompt for it: the user gets a button to start a new " +
		"session with that prompt. Don't use it for the task at hand, which you carry out here, and offer each follow-up " +
		"at most once.",
	simplifier:
		"If you find a problem outside the scope of the change under review (a pre-existing bug, a larger refactor), you " +
		"may call `suggest_new_session` with a self-contained prompt for it instead of asking for it in this review: the " +
		"user gets a button to start a new session with that prompt.",
	side:
		"When the user wants something done rather than explained (a change, a fix, a task too big for a side question), " +
		"or a topic deserves its own conversation, call `suggest_new_session` with a self-contained prompt for it: the user " +
		"gets a button to start a new session with that prompt. Offer it at most once per request, and don't call it for " +
		"plain questions.",
};

const DESCRIPTION =
	"Offer the user a button that starts a new session with the given prompt as its first message. Use it for work " +
	"or a topic that belongs in a session of its own rather than this one. It does not start anything by itself and " +
	"changes nothing.";

const shape = {
	prompt: z
		.string()
		.describe(
			"The first message for the new session. It must be self-contained, because the new session does not see this conversation: include the goal, the relevant files and the decisions made.",
		),
	title: z.string().optional().describe("A short label for the suggestion, a few words"),
};

/** `folders` as the `folder` argument's description lists them. */
const folderShape = (folders: string[]) => ({
	folder: z
		.string()
		.optional()
		.describe(
			`The folder the new session runs in: one of the folders the user has open, as listed here (${folders.join(", ")}). ` +
				"Pick the one the work belongs in; omit it for this session's folder.",
		),
});

export type SessionSuggestion = { prompt: string; title?: string; cwd?: string };

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** The tool definition: `onSuggest` gets each non-empty suggestion. `folders` lists the folders open in the user's
 *  sidebar; with two or more, the tool takes a `folder`, which must be one of them (as listed when it is called). */
export function suggestTool(onSuggest: (s: SessionSuggestion) => void, folders?: () => string[]) {
	const open = folders?.() ?? [];
	const fullShape = open.length >= 2 ? { ...shape, ...folderShape(open) } : shape;
	return tool("suggest_new_session", DESCRIPTION, fullShape, async (args: { prompt: string; title?: string; folder?: string }) => {
		const prompt = args.prompt.trim();
		const title = args.title?.trim();
		if (!prompt) return { content: [{ type: "text", text: "Not suggested: the prompt is empty." }], isError: true };
		const asked = args.folder?.trim();
		let cwd: string | undefined;
		if (asked) {
			const now = folders?.() ?? [];
			cwd = now.find((f) => trimSlash(f) === trimSlash(asked));
			if (cwd === undefined) {
				const list = now.length ? `The open folders are: ${now.join(", ")}.` : "No other folders are open.";
				return { content: [{ type: "text", text: `Not suggested: ${asked} is not a folder the user has open. ${list}` }], isError: true };
			}
		}
		onSuggest({ prompt, ...(title && { title }), ...(cwd && { cwd }) });
		return {
			content: [
				{
					type: "text",
					text: "Suggested; the user sees a button to start a new session with this prompt. Don't repeat the prompt in your reply; say briefly what the new session would do.",
				},
			],
		};
	});
}

/** An in-process MCP server holding the suggest tool, never deferred behind tool search. Build one per query. */
export const suggestServer = (onSuggest: (s: SessionSuggestion) => void, folders?: () => string[]) =>
	createSdkMcpServer({ name: SUGGEST_SERVER, version: "1.0.0", alwaysLoad: true, tools: [suggestTool(onSuggest, folders)] });

/** PreToolUse hook: the session's main agent may suggest, its subagents may not (they report the follow-up instead). */
export const suggestHook: HookCallback = async (h) => ({
	hookSpecificOutput: (h as { agent_id?: unknown }).agent_id
		? {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: "Only the session's main agent may suggest new sessions; mention the follow-up in your report instead.",
			}
		: { hookEventName: "PreToolUse", permissionDecision: "allow" },
});
