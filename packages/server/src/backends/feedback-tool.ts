// The submit_feedback MCP tool Claude agents use to report problems with the harness itself.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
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

/** The tool; `submit` records the input and returns the text the agent gets back. Never throws: a failed submit
 *  becomes an error result. */
export function feedbackTool(submit: (input: FeedbackInput) => Promise<string>) {
	return tool("submit_feedback", DESCRIPTION, shape, async (args) => {
		try {
			return { content: [{ type: "text", text: await submit(args) }] };
		} catch (e) {
			return { content: [{ type: "text", text: `Feedback not recorded: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
		}
	});
}

/** An in-process MCP server holding only the tool, never deferred behind tool search. Build one per query. */
export const feedbackServer = (submit: (input: FeedbackInput) => Promise<string>) =>
	createSdkMcpServer({ name: FEEDBACK_SERVER, version: "1.0.0", alwaysLoad: true, tools: [feedbackTool(submit)] });
