// The submit_question MCP tool: agents queue questions for the user, shown once the loop (or turn) finishes.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { OutstandingQuestion } from "@get-ouroboros/ouroboros-protocol/types";
import { ToolCallers, toolUseIdOf } from "./tool-callers.ts";

export const QUESTION_SERVER = "questions";
export const QUESTION_TOOL = `mcp__${QUESTION_SERVER}__submit_question`;
export const CANCEL_QUESTION_TOOL = `mcp__${QUESTION_SERVER}__cancel_question`;
/** Appended to the system prompt when the tool is on. */
export const QUESTION_NOTE =
	"If you have a question for the user that does not block your work (a preference, an ambiguity you resolved by " +
	"assumption, a decision they should confirm), queue it with the `submit_question` tool and carry on with your best " +
	"judgment; the user sees the queued questions once the work finishes. " +
	"If you no longer need an answer, withdraw the question with `cancel_question`.";

const DESCRIPTION =
	"Queue a question for the user. It is not answered now: the user sees all queued questions once the current loop " +
	"(or turn) finishes. Use it for non-blocking questions; give what you are doing meanwhile in assumption (why, in " +
	"context), then continue with your best judgment.";

const shape = {
	question: z.string().describe("The question for the user"),
	context: z.string().optional().describe("Why you ask, and the reasoning behind your assumption"),
	assumption: z
		.string()
		.optional()
		.describe('What you are doing meanwhile, as a short imperative the user can accept as is (e.g. "Use Postgres")'),
	options: z.array(z.string()).optional().describe("Alternative answers you suggest (other than your assumption)"),
};

const CANCEL_DESCRIPTION =
	"Withdraw a question you queued with submit_question, by the id it returned. It works on a queued question " +
	"and on one the user is already shown that they have not answered or dismissed yet (it is then marked withdrawn); " +
	"use it when you found the answer yourself.";

export const QUEUED_TEXT = (id: string) =>
	`Question queued (id: ${id}); the user will see it when the work finishes. Continue with your best judgment. ` +
	"If you later no longer need the answer, withdraw it with cancel_question.";
export const CANCELLED_TEXT = "Question withdrawn; the user will not see it.";
export const CANCELLED_SHOWN_TEXT = "Question withdrawn; it is marked withdrawn where the user sees it.";
export const NOT_CANCELLED_TEXT = "Question not withdrawn: no question has that id, or the user already answered or dismissed it.";

/** The question key a call is matched by when the CLI sent no tool_use id: the trimmed question. */
const keyOf = (i: unknown) => String((i as { question?: unknown } | null)?.question ?? "").trim();

/** The tool for one backend: `hook` (register with matcher QUESTION_TOOL; notes which subagent calls) and `server()`
 *  (a fresh in-process MCP server per query). Each queued question goes to `onQuestion` with its subagent, if any. */
export function questionTools(onQuestion: (q: Omit<OutstandingQuestion, "role">) => string, onCancel: (id: string) => "queued" | "shown" | false) {
	const callers = new ToolCallers(QUESTION_TOOL, keyOf);
	const submit = tool("submit_question", DESCRIPTION, shape, async (args, extra) => {
		const question = keyOf(args);
		if (!question) return { content: [{ type: "text", text: "Question not queued: the question is empty." }], isError: true };
		const { subagent } = callers.take(args, toolUseIdOf(extra));
		const context = args.context?.trim();
		const assumption = args.assumption?.trim();
		// An option repeating the assumption would duplicate the "keep assumption" button: drop it.
		const kept = assumption?.toLowerCase();
		const options = args.options?.map((o) => o.trim()).filter((o) => o && o.toLowerCase() !== kept);
		const id = onQuestion({
			question,
			...(context && { context }),
			...(assumption && { assumption }),
			...(options?.length && { options }),
			...(subagent && { subagent }),
		});
		return { content: [{ type: "text", text: QUEUED_TEXT(id) }] };
	});
	const cancel = tool("cancel_question", CANCEL_DESCRIPTION, { id: z.string().describe("The id submit_question returned") }, async (args) => {
		const id = args.id.trim();
		const result = id ? onCancel(id) : false;
		if (!result) return { content: [{ type: "text", text: NOT_CANCELLED_TEXT }], isError: true };
		return { content: [{ type: "text", text: result === "shown" ? CANCELLED_SHOWN_TEXT : CANCELLED_TEXT }] };
	});
	return {
		hook: callers.hook,
		/** The tool definition itself (what server() holds). */
		tool: submit,
		/** The cancel_question tool definition. */
		cancelTool: cancel,
		server: () => createSdkMcpServer({ name: QUESTION_SERVER, version: "1.0.0", alwaysLoad: true, tools: [submit, cancel] }),
	};
}
