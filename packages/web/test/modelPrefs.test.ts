import { describe, expect, test } from "bun:test";
import type { SessionState } from "@zolbooo/ouroboros-protocol";

// modelPrefs pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
const { prefCommands, withChoice } = await import("../src/modelPrefs.ts");

const models = {
	claude: [{ id: "claude-opus-5-5", name: "Opus" }, { id: "claude-sonnet-5", name: "Sonnet" }],
	agy: [{ id: "gemini-4-neon-high", name: "Neon High" }],
};
const role = (spec: string, effort?: "low" | "high") => ({ kind: spec.split(":")[0], model: spec.split(":")[1], spec, effort, effortSupported: true });
const state = {
	roles: { builder: role("claude:claude-sonnet-5", "high"), simplifier: role("claude:claude-sonnet-5", "high") },
	planner: { ...role("claude:claude-sonnet-5", "high"), busy: false },
} as unknown as SessionState;

describe("model prefs", () => {
	test("withChoice records model and effort per role", () => {
		let p = withChoice({}, { type: "setModel", role: "builder", spec: "claude:claude-opus-5-5" });
		p = withChoice(p, { type: "setEffort", role: "builder", effort: "low" });
		expect(p).toEqual({ builder: { spec: "claude:claude-opus-5-5", effort: "low" } });
	});

	test("applies valid stored picks that differ from the session", () => {
		const out = prefCommands({ builder: { spec: "claude:claude-opus-5-5", effort: "low" }, planner: { spec: "agy:gemini-4-neon-high" } }, state, models);
		expect(out).toEqual([
			{ type: "setModel", role: "builder", spec: "claude:claude-opus-5-5" },
			{ type: "setEffort", role: "builder", effort: "low" },
			{ type: "setModel", role: "planner", spec: "agy:gemini-4-neon-high" },
		]);
	});

	test("skips unchanged, unlisted, invalid and unknown-role picks", () => {
		const out = prefCommands(
			{
				builder: { spec: "claude:claude-sonnet-5", effort: "high" },
				simplifier: { spec: "claude:gone", effort: "bogus" as never },
				nope: { spec: "claude:claude-opus-5-5" },
			} as never,
			state,
			models,
		);
		expect(out).toEqual([]);
	});

	test("keeps a valid effort when the stored model is no longer listed", () => {
		expect(prefCommands({ builder: { spec: "claude:gone", effort: "low" } }, state, models)).toEqual([{ type: "setEffort", role: "builder", effort: "low" }]);
	});
});
