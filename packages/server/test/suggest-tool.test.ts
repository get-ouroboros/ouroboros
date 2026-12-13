import { expect, test } from "bun:test";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { Scripted, result as okResult } from "./scripted-query.ts";
import { SUGGEST_SERVER, type SessionSuggestion, suggestTool } from "../src/backends/suggest-tool.ts";

type Handler = (a: unknown, e: unknown) => Promise<{ isError?: boolean }>;
type Tool = { handler: Handler; inputSchema: Record<string, unknown> };
const toolOf = (onSuggest: (s: SessionSuggestion) => void, folders?: () => string[]) => suggestTool(onSuggest, folders) as unknown as Tool;
const handlerOf = (onSuggest: (s: SessionSuggestion) => void, folders?: () => string[]) => toolOf(onSuggest, folders).handler;

test("the handler trims the prompt, omits a blank title and refuses an empty prompt", async () => {
	const got: SessionSuggestion[] = [];
	const h = handlerOf((s) => got.push(s));
	expect((await h({ prompt: "  do it \n", title: " Do it " }, {})).isError).toBeUndefined();
	await h({ prompt: "again", title: "   " }, {});
	expect(got).toEqual([{ prompt: "do it", title: "Do it" }, { prompt: "again" }]);
	expect((await h({ prompt: "  \n" }, {})).isError).toBe(true);
	expect(got).toHaveLength(2);
});

test("the folder argument is offered only with two or more open folders", () => {
	expect(Object.keys(toolOf(() => {}).inputSchema)).not.toContain("folder");
	expect(Object.keys(toolOf(() => {}, () => ["/w"]).inputSchema)).not.toContain("folder");
	expect(Object.keys(toolOf(() => {}, () => ["/w", "/w/a"]).inputSchema)).toContain("folder");
});

test("a folder must be one the user has open (as listed when called), and comes back as the suggestion's cwd", async () => {
	const got: SessionSuggestion[] = [];
	let open = ["/w", "/w/a"];
	const h = handlerOf((s) => got.push(s), () => open);
	expect((await h({ prompt: "x", folder: "/w/a/" }, {})).isError).toBeUndefined();
	expect((await h({ prompt: "y", folder: "/elsewhere" }, {})).isError).toBe(true);
	open = ["/w", "/w/b"];
	expect((await h({ prompt: "z", folder: "/w/a" }, {})).isError).toBe(true);
	expect((await h({ prompt: "z", folder: "/w/b" }, {})).isError).toBeUndefined();
	expect(got).toEqual([{ prompt: "x", cwd: "/w/a" }, { prompt: "z", cwd: "/w/b" }]);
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

test("the backend passes suggestSessions.folders to the tool and the picked folder onto the event", async () => {
	const events: AgentEvent[] = [];
	const b = new Rig({ suggestSessions: { folders: () => ["/w", "/w/a"] } });
	const turn = b.send("go", (e) => events.push(e)).catch(() => {});
	await b.ready;
	await b.call({ prompt: "fix", folder: "/w/a" });
	expect(events.filter((e) => e.type === "suggestion")).toEqual([{ type: "suggestion", prompt: "fix", cwd: "/w/a" }]);
	b.q!.push(okResult);
	await turn;
});
