import { expect, test } from "bun:test";
import { AGENT_COMMANDS_MAX, agentCommandRows, dropPendingCommands, isAgentCommand, requestRoleCommands, resetCommands, roleCommands, setRoleCommands, syncCommandKinds } from "../src/agentCommands.ts";

const commands = [
	{ name: "simplify", description: "Review changed code" },
	{ name: "review", description: "Review a PR", argumentHint: "<pr>" },
	{ name: "clear", description: "clashes with the app" },
];
const reserved = new Set(["/clear", "/ca"]);

test("rows are the commands whose name starts with the typed text, minus reserved names", () => {
	expect(agentCommandRows(commands, "/", reserved).map((r) => r.name)).toEqual(["/simplify", "/review"]);
	expect(agentCommandRows(commands, "/si", reserved)).toEqual([{ name: "/simplify", hint: "Review changed code", value: "/simplify" }]);
	expect(agentCommandRows(commands, "/x", reserved)).toEqual([]);
});

test("a command with an argument hint shows it and leaves a space after the name", () => {
	expect(agentCommandRows(commands, "/rev", reserved)).toEqual([{ name: "/review", hint: "Review a PR (<pr>)", value: "/review " }]);
});

test("a long list is capped", () => {
	const many = Array.from({ length: AGENT_COMMANDS_MAX + 10 }, (_, i) => ({ name: `s${i}`, description: "" }));
	expect(agentCommandRows(many, "/", reserved)).toHaveLength(AGENT_COMMANDS_MAX);
});

test("isAgentCommand knows listed, unreserved names only", () => {
	expect(isAgentCommand(commands, "/simplify", reserved)).toBe(true);
	expect(isAgentCommand(commands, "/clear", reserved)).toBe(false);
	expect(isAgentCommand(commands, "/nope", reserved)).toBe(false);
});

const state = (kind: "claude" | "agy") => ({ roles: { builder: { kind } } }) as any;

test("a role's commands are asked for once, stored, and forgotten on a reset", () => {
	resetCommands();
	expect(requestRoleCommands("builder", "claude")).toBe(true);
	expect(requestRoleCommands("builder", "claude")).toBe(false);
	expect(roleCommands("builder")).toEqual([]);
	setRoleCommands("builder", commands);
	expect(roleCommands("builder")).toEqual(commands);
	expect(requestRoleCommands("builder", "claude")).toBe(false);
	resetCommands();
	expect(roleCommands("builder")).toEqual([]);
	setRoleCommands("builder", commands);
	expect(roleCommands("builder")).toEqual([]);
});

test("a dropped socket re-asks the requests still waiting but keeps what arrived", () => {
	resetCommands();
	requestRoleCommands("builder", "claude");
	requestRoleCommands("simplifier", "claude");
	setRoleCommands("simplifier", commands);
	dropPendingCommands();
	expect(requestRoleCommands("builder", "claude")).toBe(true);
	expect(requestRoleCommands("simplifier", "claude")).toBe(false);
	resetCommands();
});

test("a backend kind change forgets the role's commands", () => {
	resetCommands();
	requestRoleCommands("builder", "agy");
	setRoleCommands("builder", []);
	expect(syncCommandKinds(state("agy"))).toEqual([]);
	expect(syncCommandKinds(state("claude"))).toEqual(["builder"]);
	expect(requestRoleCommands("builder", "claude")).toBe(true);
	resetCommands();
});

test("a role asked before its kind was known takes the first state's kind", () => {
	resetCommands();
	requestRoleCommands("builder", undefined);
	expect(syncCommandKinds(state("claude"))).toEqual([]);
	expect(syncCommandKinds(state("agy"))).toEqual(["builder"]);
	resetCommands();
});
