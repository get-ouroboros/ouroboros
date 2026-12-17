// The notify_user MCP tool: an agent sends the user a notification (desktop on the page, phone through ntfy).

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

export const NOTIFY_SERVER = "notify";
export const NOTIFY_TOOL = `mcp__${NOTIFY_SERVER}__notify_user`;
/** Appended to the system prompt when the tool is on. */
export const NOTIFY_NOTE =
	"You may call `notify_user` to send the user a notification (on their desktop or phone) for something they would want to know " +
	"while away: work that needs them, an important milestone in long-running work, a blocker. Keep it to one or two " +
	"self-contained sentences. Don't use it for routine progress or at the end of a turn, which already notifies them.";

const DESCRIPTION =
	"Send the user a notification, shown on their desktop if they are away from the page and sent to their phone if " +
	"that is set up. Use it for things the user would want to know while away: work that needs them, an important " +
	"milestone in long-running work, a blocker. Not for routine progress, and not at the end of a turn (that already " +
	"notifies them automatically).";

const shape = {
	message: z
		.string()
		.describe("The notification's text: one or two short sentences, self-contained, because the user may read it on a phone without the conversation."),
	title: z.string().optional().describe("A short title, a few words"),
};

export type UserNotification = { message: string; title?: string };

/** The tool definition: `onNotify` gets each non-empty notification. */
export function notifyTool(onNotify: (n: UserNotification) => void) {
	return tool("notify_user", DESCRIPTION, shape, async (args: { message: string; title?: string }) => {
		const message = args.message.trim();
		const title = args.title?.trim();
		if (!message) return { content: [{ type: "text", text: "Not sent: the message is empty." }], isError: true };
		onNotify({ message, ...(title && { title }) });
		return {
			content: [
				{
					type: "text",
					text: "Sent; the user gets the notification if they are away from the page (desktop or phone). Don't repeat it in your reply.",
				},
			],
		};
	});
}

/** An in-process MCP server holding the notify tool, never deferred behind tool search. Build one per query. */
export const notifyServer = (onNotify: (n: UserNotification) => void) =>
	createSdkMcpServer({ name: NOTIFY_SERVER, version: "1.0.0", alwaysLoad: true, tools: [notifyTool(onNotify)] });

/** PreToolUse hook: the session's main agent may notify the user, its subagents may not. */
export const notifyHook: HookCallback = async (h) => ({
	hookSpecificOutput: (h as { agent_id?: unknown }).agent_id
		? {
				hookEventName: "PreToolUse",
				permissionDecision: "deny",
				permissionDecisionReason: "Only the session's main agent may notify the user; mention it in your report instead.",
			}
		: { hookEventName: "PreToolUse", permissionDecision: "allow" },
});
