// Works out which agent made each call of an in-process MCP tool, via a PreToolUse hook.

import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

/** The tool_use id of an MCP tool call, from its handler's `extra`. The SDK types `extra` as unknown; the Claude Code
 *  CLI (2.1.334, bundled with agent SDK 0.3.334) puts the id in the tools/call request's `_meta` under
 *  "claudecode/toolUseId", which the MCP server hands on as `extra._meta`. Undefined when absent. */
export function toolUseIdOf(extra: unknown): string | undefined {
	const meta = (extra as Record<string, Record<string, unknown> | undefined> | null | undefined)?.["_meta"];
	const id = meta?.["claudecode/toolUseId"];
	return typeof id === "string" && id ? id : undefined;
}

const MAX_PENDING = 50; // hooked calls not (yet) handled, e.g. denied ones; the oldest go first

/**
 * The tool's handler cannot tell who called it (it runs in this process, with only the input and the tool_use id),
 * so a PreToolUse hook on the tool ({@link hook}) notes each call first: the hook input carries `agent_id` and
 * `agent_type` when the call comes from inside a subagent, and the call's `tool_use_id`. A PreToolUse hook runs before
 * the tool does, so the note is there by the time the handler asks ({@link take}); it is matched by tool_use id, or
 * by `keyOf(input)` when the CLI sent no id.
 */
export class ToolCallers {
	private pending: { id: string; key: string; subagent?: string; agentId?: string }[] = [];

	constructor(
		private toolName: string,
		private keyOf: (input: unknown) => string,
	) {}

	/** The PreToolUse hook to register with matcher toolName. It only takes notes: it never allows or denies.
	 *  agent_type alone (without agent_id) is the session's own agent started with --agent, not a subagent. */
	readonly hook: HookCallback = async (h) => {
		const i = h as PreToolUseHookInput;
		if (i.hook_event_name !== "PreToolUse" || i.tool_name !== this.toolName) return {};
		const sub = i.agent_id ? { subagent: i.agent_type || "subagent", agentId: i.agent_id } : {};
		this.pending.push({ id: i.tool_use_id, key: this.keyOf(i.tool_input), ...sub });
		if (this.pending.length > MAX_PENDING) this.pending.shift();
		return {};
	};

	/** The note for this call; empty for the session's own agent or a call no hook noted.
	 *  Consumes the note. */
	take(input: unknown, toolUseId: string | undefined): { subagent?: string; agentId?: string } {
		let at = toolUseId ? this.pending.findIndex((p) => p.id === toolUseId) : -1;
		if (at < 0) {
			const key = this.keyOf(input);
			at = this.pending.findIndex((p) => p.key === key);
		}
		return at < 0 ? {} : this.pending.splice(at, 1)[0]!;
	}
}
