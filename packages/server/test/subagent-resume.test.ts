import { expect, test } from "bun:test";
import type { AgentEvent } from "@zolbooo/ouroboros-protocol/types";
import { result, Scripted, sys } from "./scripted-query.ts";

const usage = { input_tokens: 0, output_tokens: 0 };
let n = 0;
const assistant = (content: Record<string, unknown>[], parent: string | null = null, agentId?: string) => ({
	type: "assistant",
	parent_tool_use_id: parent,
	...(agentId && { agent_id: agentId }),
	session_id: "s",
	message: { id: `m${++n}`, model: "claude-opus-5-5", usage, content },
});
const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const toolResult = (id: string, text: string) => ({ type: "user", parent_tool_use_id: null, session_id: "s", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });

const delivered = (agentId: string) => `This agent's report was delivered to you as a message from "${agentId}" (its SubagentHandback call). Read it there; it is not repeated here.

agentId: ${agentId} (use SendMessage with to: '...', summary: '...' to continue this agent)
<usage>subagent_tokens: 1</usage>`;
const injectedHandback = (agentId: string, report: string) => ({
	type: "user",
	parent_tool_use_id: null,
	session_id: "s",
	message: { role: "user", content: `<agent-message from="${agentId}">\n[Subagent hand-back] The implementer subagent finished. The report follows:\n\n    ${report}\n</agent-message>` },
});

/** A foreground implementer (Agent call A, agent X) that hands back `report`. */
const firstRun = (report: string) => [
	assistant([call("A", "Agent", { subagent_type: "implementer", description: "Fix the bug", prompt: "fix it" })]),
	assistant([call("H1", "SubagentHandback", { message: report })], "A", "X"),
	toolResult("A", delivered("X")),
];

/** The main agent messages X (SendMessage S); X runs in the background, under A, and hands back `report`. */
const resumedRun = (report: string) => [
	assistant([call("S", "SendMessage", { to: "X", message: "now fix the tests" })]),
	toolResult("S", "Message sent"),
	sys({ subtype: "task_started", task_id: "X", task_type: "local_agent", description: "Fix the bug", tool_use_id: "S", is_backgrounded: true }),
	result,
	assistant([call("H2", "SubagentHandback", { message: report })], "A", "X"),
	injectedHandback("X", report),
	sys({ subtype: "task_notification", task_id: "X", status: "completed", summary: 'This agent\'s report was delivered to you as a message from "X".' }),
	sys({ subtype: "background_tasks_changed", tasks: [] }),
	result,
];

/** The completions of Agent call A among a turn's events. */
const completionsOfA = (events: AgentEvent[]) => events.filter((e) => e.type === "tool" && e.id === "A" && e.status !== "started");

test("a subagent resumed by SendMessage in a later turn completes its original Agent call", async () => {
	const b = new Scripted({}, [[...firstRun("first report"), result], resumedRun("second report")]);
	const turn1: AgentEvent[] = [];
	await b.send("build", (e) => turn1.push(e));
	expect(completionsOfA(turn1)).toEqual([expect.objectContaining({ status: "completed", output: "first report", agentId: "X", subagentType: "implementer" })]);

	const turn2: AgentEvent[] = [];
	await b.send("and the tests", (e) => turn2.push(e));
	expect(completionsOfA(turn2)).toEqual([expect.objectContaining({ type: "tool", id: "A", status: "completed", output: "second report", agentId: "X", subagentType: "implementer", summary: "Fix the bug" })]);
	expect(turn2.find((e) => e.type === "task" && e.status === "completed")).toMatchObject({ id: "X", toolId: "S", output: "second report" });
});

test("a later turn's injected hand-back alone completes the original Agent call", async () => {
	const b = new Scripted({}, [[...firstRun("first report"), result], [injectedHandback("X", "second report"), result]]);
	await b.send("build", () => {});
	const turn2: AgentEvent[] = [];
	await b.send("and the tests", (e) => turn2.push(e));
	expect(completionsOfA(turn2)).toEqual([expect.objectContaining({ status: "completed", output: "second report" })]);
});

test("a subagent resumed within the same turn completes its Agent call for each run", async () => {
	const b = new Scripted({}, [[...firstRun("first report"), ...resumedRun("second report")]]);
	const events: AgentEvent[] = [];
	await b.send("build", (e) => events.push(e));
	expect(completionsOfA(events).map((e) => (e as { output?: string }).output)).toEqual(["first report", "second report"]);
});

test("reset forgets the subagents of the old session", async () => {
	const b = new Scripted({}, [[...firstRun("first report"), result], [injectedHandback("X", "second report"), result]]);
	await b.send("build", () => {});
	await b.reset();
	const turn2: AgentEvent[] = [];
	await b.send("hi", (e) => turn2.push(e));
	expect(completionsOfA(turn2)).toEqual([]);
});
