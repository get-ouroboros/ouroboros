// The submit_question MCP tool: agents queue questions for the user, shown once the loop (or turn) finishes.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { OutstandingQuestion } from "@get-ouroboros/ouroboros-protocol/types";
import { ToolCallers, toolUseIdOf } from "./tool-callers.ts";

export const QUESTION_SERVER = "questions";
export const QUESTION_TOOL = `mcp__${QUESTION_SERVER}__submit_question`;
/** Appended to the system prompt when the tool is on. */
export const QUESTION_NOTE =
	"If you have a question for the user that does not block your work (a preference, an ambiguity you resolved by " +
	"assumption, a decision they should confirm), queue it with the `submit_question` tool and carry on with your best " +
	"judgment; the user sees the queued questions once the work finishes.";

const DESCRIPTION =
	"Queue a question for the user. It is not answered now: the user sees all queued questions once the current loop " +
	"(or turn) finishes. Use it for non-blocking questions; state the assumption you made in context, then continue " +
	"with your best judgment.";

const shape = {
	question: z.string().describe("The question for the user"),
	context: z.string().optional().describe("Why you ask, and what you assumed meanwhile"),
	options: z.array(z.string()).optional().describe("Possible answers you suggest"),
};

export const QUEUED_TEXT = "Question queued; the user will see it when the work finishes. Continue with your best judgment.";

/** The question key a call is matched by when the CLI sent no tool_use id: the trimmed question. */
const keyOf = (i: unknown) => String((i as { question?: unknown } | null)?.question ?? "").trim();

/** The tool for one backend: `hook` (register with matcher QUESTION_TOOL; notes which subagent calls) and `server()`
 *  (a fresh in-process MCP server per query). Each queued question goes to `onQuestion` with its subagent, if any. */
export function questionTools(onQuestion: (q: Omit<OutstandingQuestion, "role">) => void) {
	const callers = new ToolCallers(QUESTION_TOOL, keyOf);
	const submit = tool("submit_question", DESCRIPTION, shape, async (args, extra) => {
		const question = keyOf(args);
		if (!question) return { content: [{ type: "text", text: "Question not queued: the question is empty." }], isError: true };
		const { subagent } = callers.take(args, toolUseIdOf(extra));
		const context = args.context?.trim();
		const options = args.options?.map((o) => o.trim()).filter(Boolean);
		onQuestion({ question, ...(context && { context }), ...(options?.length && { options }), ...(subagent && { subagent }) });
		return { content: [{ type: "text", text: QUEUED_TEXT }] };
	});
	return {
		hook: callers.hook,
		/** The tool definition itself (what server() holds). */
		tool: submit,
		server: () => createSdkMcpServer({ name: QUESTION_SERVER, version: "1.0.0", alwaysLoad: true, tools: [submit] }),
	};
}
