import { expect, test } from "bun:test";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { NOTIFY_NOTE, NOTIFY_SERVER, NOTIFY_TOOL } from "../src/backends/notify-tool.ts";
import { Scripted, result as okResult } from "./scripted-query.ts";

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false };
const hooksOf = (o: Options) => o.hooks?.PreToolUse?.find((m) => m.matcher === NOTIFY_TOOL)?.hooks ?? [];
const appendOf = (o: Options) => (o.systemPrompt as { append?: string }).append ?? "";

test("with notifyUser every role gets the notify server, the hook and the note; without it none do", () => {
	for (const opts of [base, { ...base, readOnly: true }, { ...base, readOnly: true, side: true }]) {
		const on = new Probe({ ...opts, notifyUser: true }).options();
		expect(on.mcpServers?.[NOTIFY_SERVER]).toBeDefined();
		expect(hooksOf(on)).toHaveLength(1);
		expect(appendOf(on)).toContain(NOTIFY_NOTE);
		const off = new Probe(opts).options();
		expect(off.mcpServers?.[NOTIFY_SERVER]).toBeUndefined();
		expect(hooksOf(off)).toHaveLength(0);
		expect(appendOf(off)).not.toContain("notify_user");
	}
	expect(NOTIFY_TOOL).toBe("mcp__notify__notify_user");
});

test("the notify tool is allowed without asking, and its hook denies subagents", async () => {
	const o = new Probe({ ...base, notifyUser: true, askPermission: async () => false }).options();
	expect(await o.canUseTool!(NOTIFY_TOOL, { message: "m" }, {} as never)).toMatchObject({ behavior: "allow" });
	const hook = hooksOf(o)[0]!;
	const run = async (input: object) => ((await hook(input as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput;
	expect(await run({ hook_event_name: "PreToolUse" })).toMatchObject({ permissionDecision: "allow" });
	expect(await run({ hook_event_name: "PreToolUse", agent_id: "a1" })).toMatchObject({ permissionDecision: "deny" });
});

type Handler = (a: unknown, e: unknown) => Promise<{ isError?: boolean }>;
class Rig extends Scripted {
	options!: Options;
	protected override startQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options): Query {
		this.options = options;
		return super.startQuery(prompt, options);
	}
	call(args: object) {
		const tools = (this.options.mcpServers![NOTIFY_SERVER] as unknown as { instance: Record<string, Record<string, { handler: Handler }>> }).instance["_registeredTools"]!;
		return tools.notify_user!.handler(args, {});
	}
}

test("a notification becomes a notify event of the turn, and is dropped once the turn is stopped", async () => {
	const events: AgentEvent[] = [];
	const b = new Rig({ notifyUser: true });
	const turn = b.send("go", (e) => events.push(e)).catch(() => {});
	await b.ready;
	await b.call({ message: " Needs you ", title: "Blocked" });
	await b.call({ message: "second" });
	expect(events.filter((e) => e.type === "notify")).toEqual([
		{ type: "notify", message: "Needs you", title: "Blocked" },
		{ type: "notify", message: "second" },
	]);
	await b.interrupt();
	await Bun.sleep(10);
	await b.call({ message: "late" });
	expect(events.filter((e) => e.type === "notify")).toHaveLength(2);
	b.q!.push(okResult);
	await turn;
});

const toolUse = (id: string, input: Record<string, unknown>) => ({
	type: "assistant",
	parent_tool_use_id: null,
	session_id: "s",
	message: { id: `m-${id}`, model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: NOTIFY_TOOL, input }] },
});

test("the tool row is labelled Notify user and summarised by title, else message", async () => {
	const b = new Scripted({}, [[toolUse("N1", { message: "the message", title: "The title" }), toolUse("N2", { message: "only message" }), okResult]]);
	const events: AgentEvent[] = [];
	await b.send("go", (e) => events.push(e));
	const tools = events.filter((e) => e.type === "tool") as { id: string; name: string; summary?: string }[];
	const of = (id: string) => tools.find((t) => t.id === id)!;
	expect(of("N1")).toMatchObject({ name: "Notify user", summary: "The title" });
	expect(of("N2")).toMatchObject({ name: "Notify user", summary: "only message" });
});
