import { afterEach, describe, expect, test } from "bun:test";
import { agentGroup, setAgentGrouping } from "../src/agentGroups.ts";

afterEach(() => setAgentGrouping(undefined));

describe("agentGroup", () => {
	test("ungrouped until a grouping is set, and again once it is cleared", () => {
		const sub = { type: "implementer", name: "Agent(implementer)", summary: "x" };
		expect(agentGroup(sub)).toBeUndefined();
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
