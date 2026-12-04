import { afterEach, describe, expect, test } from "bun:test";
import { agentGroup, groupByType, setAgentGrouping } from "../src/agentGroups.ts";

afterEach(() => setAgentGrouping(groupByType));

describe("agentGroup", () => {
	test("groups by type by default", () => {
		expect(agentGroup({ type: "Explore", name: "Agent(Explore)", summary: "x" })).toBe("Explore");
		expect(agentGroup({ name: "Agent", summary: "x" })).toBeUndefined();
	});

	test("a custom grouping replaces the default, and clearing it leaves rows ungrouped", () => {
		const sub = { type: "implementer", name: "Agent(implementer)", summary: "x" };
		setAgentGrouping((s) => (s.type === "implementer" ? "Implementers" : undefined));
		expect(agentGroup(sub)).toBe("Implementers");
		expect(agentGroup({ ...sub, type: "Explore" })).toBeUndefined();
		setAgentGrouping(undefined);
		expect(agentGroup(sub)).toBeUndefined();
	});

	test("a blank heading or a throwing function lists the row ungrouped", () => {
		const sub = { name: "Agent(x)", summary: "" };
		setAgentGrouping(() => "  ");
		expect(agentGroup(sub)).toBeUndefined();
		const orig = console.error;
		console.error = () => {};
		setAgentGrouping(() => {
			throw new Error("boom");
		});
		expect(agentGroup(sub)).toBeUndefined();
		console.error = orig;
	});
});
