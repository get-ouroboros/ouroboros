import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { subagentLaunch } from "../src/backends/claude.ts";
import { result, Scripted } from "./scripted-query.ts";

const agents = {
	implementer: { description: "d", prompt: "p", model: "sonnet", effort: "medium" },
	inheriting: { description: "d", prompt: "p", model: "inherit" },
} as never;

test("a defined subagent runs on its own model and effort", () => {
	expect(subagentLaunch(agents, "implementer", {}, "opus", "high")).toEqual({ model: "sonnet", effort: "medium" });
});

test("the call's own model and effort win", () => {
	expect(subagentLaunch(agents, "implementer", { model: "haiku", effort: "max" }, "opus", "high")).toEqual({ model: "haiku", effort: "max" });
	expect(subagentLaunch(agents, "implementer", { effort: "bogus" }, "opus", "high")).toEqual({ model: "sonnet", effort: "medium" });
});

test("an inheriting definition uses the session's model and effort", () => {
	expect(subagentLaunch(agents, "inheriting", {}, "opus", "high")).toEqual({ model: "opus", effort: "high" });
});

test("the session's \"default\" alias names no model", () => {
	expect(subagentLaunch(agents, "inheriting", {}, "default", "high")).toEqual({ effort: "high" });
});

test("a built-in type has no known model but the session's effort", () => {
	expect(subagentLaunch(agents, "Explore", {}, "opus", "high")).toEqual({ effort: "high" });
	expect(subagentLaunch(undefined, "Explore", { model: "haiku", effort: "low" }, "opus", "high")).toEqual({ model: "haiku", effort: "low" });
});

test("a fork runs on the session's model and effort, whatever the call asks", () => {
	expect(subagentLaunch(agents, "fork", { model: "haiku", effort: "low" }, "opus", "high")).toEqual({ model: "opus", effort: "high" });
});

const usage = { input_tokens: 100, output_tokens: 10 };
let n = 0;
const assistant = (content: Record<string, unknown>[], parent: string | null = null, model = "claude-opus-5-5") => ({
	type: "assistant",
	parent_tool_use_id: parent,
	session_id: "s",
	message: { id: `m${++n}`, model, usage, content },
});
const agentCall = (id: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name: "Agent", input: { description: "task", prompt: "do it", ...input } });

test("a subagent's start and context events agree on its model and effort", async () => {
	const b = new Scripted({ effort: "high" }, [
		[
			assistant([agentCall("A", { subagent_type: "implementer" }), agentCall("B", { subagent_type: "Explore" }), agentCall("C", { subagent_type: "implementer", effort: "max" })]),
			assistant([{ type: "text", text: "on it" }], "A", "claude-sonnet-5-5"),
			assistant([{ type: "text", text: "looking" }], "B", "claude-haiku-5-5"),
			assistant([{ type: "text", text: "on it" }], "C", "claude-sonnet-5-5"),
			result,
		],
	]);
	const events: AgentEvent[] = [];
	await b.send("build", (e) => events.push(e));
	const started = (id: string) => events.find((e) => e.type === "tool" && e.id === id && e.status === "started");
	const context = (id: string) => events.find((e) => e.type === "context" && e.parentId === id);
	expect(started("A")).toMatchObject({ model: "sonnet", effort: "medium" });
	expect(context("A")).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
	expect(started("B")).toMatchObject({ effort: "high" });
	expect(started("B")).not.toHaveProperty("model");
	expect(context("B")).toMatchObject({ model: "claude-haiku-5-5", effort: "high" });
	expect(started("C")).toMatchObject({ model: "sonnet", effort: "max" });
	expect(context("C")).toMatchObject({ effort: "max" });
});

test("a subagent resumed in a later turn keeps its effort", async () => {
	const b = new Scripted({ effort: "high" }, [
		[assistant([agentCall("A", { subagent_type: "implementer", effort: "max" })]), assistant([{ type: "text", text: "on it" }], "A", "claude-sonnet-5-5"), result],
		[assistant([{ type: "tool_use", id: "S", name: "SendMessage", input: { to: "X", message: "and the tests" } }]), assistant([{ type: "text", text: "again" }], "A", "claude-sonnet-5-5"), result],
	]);
	await b.send("build", () => {});
	const events: AgentEvent[] = [];
	await b.send("and the tests", (e) => events.push(e));
	expect(events.find((e) => e.type === "context" && e.parentId === "A")).toMatchObject({ effort: "max" });
});
