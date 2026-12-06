import { expect, test } from "bun:test";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { Scripted, result as okResult } from "./scripted-query.ts";
import { SUGGEST_SERVER, type SessionSuggestion, suggestTool } from "../src/backends/suggest-tool.ts";

type Handler = (a: unknown, e: unknown) => Promise<{ isError?: boolean }>;
const handlerOf = (onSuggest: (s: SessionSuggestion) => void) => (suggestTool(onSuggest) as unknown as { handler: Handler }).handler;

test("the handler trims the prompt, omits a blank title and refuses an empty prompt", async () => {
	const got: SessionSuggestion[] = [];
	const h = handlerOf((s) => got.push(s));
	expect((await h({ prompt: "  do it \n", title: " Do it " }, {})).isError).toBeUndefined();
	await h({ prompt: "again", title: "   " }, {});
	expect(got).toEqual([{ prompt: "do it", title: "Do it" }, { prompt: "again" }]);
	expect((await h({ prompt: "  \n" }, {})).isError).toBe(true);
	expect(got).toHaveLength(2);
});

class Rig extends Scripted {
	options!: Options;
	protected override startQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options): Query {
		this.options = options;
		return super.startQuery(prompt, options);
	}
	call(args: object) {
		const tools = (this.options.mcpServers![SUGGEST_SERVER] as unknown as { instance: Record<string, Record<string, { handler: Handler }>> }).instance["_registeredTools"]!;
		return tools.suggest_new_session!.handler(args, {});
	}
}

test("a suggestion becomes a suggestion event of the turn, and is dropped once the turn is stopped", async () => {
	const events: AgentEvent[] = [];
	const b = new Rig({ suggestSessions: true });
	const turn = b.send("go", (e) => events.push(e)).catch(() => {});
	await b.ready;
	await b.call({ prompt: " fix x ", title: "Fix x" });
	await b.call({ prompt: "second" });
	expect(events.filter((e) => e.type === "suggestion")).toEqual([
		{ type: "suggestion", prompt: "fix x", title: "Fix x" },
		{ type: "suggestion", prompt: "second" },
	]);
	await b.interrupt();
	await Bun.sleep(10);
	await b.call({ prompt: "late" });
	expect(events.filter((e) => e.type === "suggestion")).toHaveLength(2);
	b.q!.push(okResult);
	await turn;
});
