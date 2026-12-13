import { describe, expect, test } from "bun:test";
import { agyBaseOf, buildModelRows, customSpec, effortSliderStops, filterEntries, modelEntries, readOnlyCanRun } from "../src/modelSearch.ts";
import { EFFORTS } from "@get-ouroboros/ouroboros-protocol";

const models = {
	claude: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "" }],
	agy: [
		{ id: "gemini-4-neon-low", name: "Gemini 4 Neon (low)" },
		{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (high)" },
		{ id: "opencode:openrouter/anthropic/claude-opus-5.5", name: "Claude Opus 5.5 via OpenRouter" },
		{ id: "opencode:google-ai-plan/gemini-4-neon-low", name: "Gemini 4 Neon via OpenCode (low)" },
		{ id: "opencode:google-ai-plan/gemini-4-neon-high", name: "Gemini 4 Neon via OpenCode (high)" },
	],
};

test("groups in order, merging effort siblings", () => {
	const es = modelEntries(models);
	expect(es.map((e) => [e.group, e.spec, e.name])).toEqual([
		["claude", "claude:opus", "Opus"],
		["claude", "claude:sonnet", "sonnet"],
		["agy", "agy:gemini-4-neon-low", "Gemini 4 Neon"],
		["opencode", "agy:opencode:openrouter/anthropic/claude-opus-5.5", "Claude Opus 5.5 via OpenRouter"],
		["opencode", "agy:opencode:google-ai-plan/gemini-4-neon-low", "Gemini 4 Neon via OpenCode"],
	]);
});

test("the current sibling represents its merged entry; an unlisted current is added", () => {
	expect(modelEntries(models, "agy:gemini-4-neon-high").find((e) => e.key === "agy:gemini-4-neon")?.spec).toBe("agy:gemini-4-neon-high");
	const es = modelEntries(models, "agy:opencode:x/y", "X Y");
	expect(es.at(-1)).toMatchObject({ spec: "agy:opencode:x/y", name: "X Y", group: "opencode" });
});

test("filter matches spec or name case-insensitively", () => {
	const es = modelEntries(models);
	expect(filterEntries(es, "")).toHaveLength(5);
	expect(filterEntries(es, " OPENROUTER ").map((e) => e.group)).toEqual(["opencode"]);
	expect(filterEntries(es, "neon")).toHaveLength(2);
	expect(filterEntries(es, "nothing")).toEqual([]);
});

test("customSpec: offered unless empty or exactly listed", () => {
	const es = modelEntries(models);
	expect(customSpec(es, "")).toBeUndefined();
	expect(customSpec(es, "claude:opus")).toBeUndefined();
	expect(customSpec(es, " claude:foo ")).toBe("claude:foo");
	expect(customSpec(es, "claude")).toBe("claude");
});

test("non-plan OpenCode ids ending in an effort word are models of their own, not effort siblings", () => {
	const es = modelEntries({
		agy: [
			{ id: "opencode:openrouter/qwen/qwen3", name: "Qwen3" },
			{ id: "opencode:openrouter/qwen/qwen3-max", name: "Qwen3 Max" },
			{ id: "opencode:openai/o3-mini-high", name: "o3 mini high" },
		],
	});
	expect(es.map((e) => e.spec)).toEqual(["agy:opencode:openrouter/qwen/qwen3", "agy:opencode:openrouter/qwen/qwen3-max", "agy:opencode:openai/o3-mini-high"]);
	expect(agyBaseOf("agy:opencode:openrouter/qwen/qwen3-max")).toBeUndefined();
	expect(agyBaseOf("agy:opencode:google-ai-plan/gemini-4-neon-high")).toBe("agy:opencode:google-ai-plan/gemini-4-neon");
});

test("read-only agents run Claude, agy and Google's OpenCode providers only; bare opencode: specs group as OpenCode", () => {
	expect(["claude:opus", "agy:gemini-4-neon-high", "agy:opencode:google-ai-plan/gemini-4-neon-high", "opencode:google-ai-plan/gemini-4-neon"].every(readOnlyCanRun)).toBe(true);
	expect(readOnlyCanRun("agy:opencode:google/gemini-4-neon")).toBe(true);
	expect(readOnlyCanRun("agy:opencode:google-vertex/gemini-4-neon")).toBe(true);
	expect(readOnlyCanRun("agy:opencode:googlex/gemini-4-neon")).toBe(false);
	expect(readOnlyCanRun("agy:opencode:openrouter/anthropic/claude-opus-5.5")).toBe(false);
	expect(readOnlyCanRun("opencode:openrouter/x")).toBe(false);
	expect(modelEntries({}, "opencode:foo/bar").at(-1)?.group).toBe("opencode");
});

test("the effort slider starts at the role's effort, marked current only on its own model", () => {
	const all = EFFORTS;
	// Gemini (medium) -> Claude: starts at medium, nothing current.
	expect(effortSliderStops(all, "medium", false)).toEqual({ start: all.indexOf("medium"), current: -1 });
	// Claude (max) -> the same Claude model: max, and current.
	expect(effortSliderStops(all, "max", true)).toEqual({ start: all.indexOf("max"), current: all.indexOf("max") });
	// A model without effort -> Claude: high.
	expect(effortSliderStops(all, undefined, false)).toEqual({ start: all.indexOf("high"), current: -1 });
	// An effort the picked model does not offer: high, else the middle.
	expect(effortSliderStops(["low", "high"], "max", false).start).toBe(1);
	expect(effortSliderStops(["low", "medium", "xhigh"], "max", false).start).toBe(1);
});

const e = (spec: string) => ({ spec, key: spec, name: spec, group: "claude" as const });
const efforts = (spec: string) => (spec === "claude:c" ? undefined : { efforts: ["low", "high"] as const, start: 1, current: 0 });

describe("buildModelRows", () => {
	const entries = [e("claude:a"), e("claude:b"), e("claude:c")];
	test("expands only the given model, after it", () => {
		const rows = buildModelRows(entries, "claude:b", efforts);
		expect(rows.map((r) => (r.kind === "model" ? r.entry.spec : `${r.entry.spec}/${r.effort}`))).toEqual(["claude:a", "claude:b", "claude:b/low", "claude:b/high", "claude:c"]);
		expect(rows.map((r) => r.kind === "model" && (r.efforts ?? "none"))).toEqual(["collapsed", "expanded", false, false, "none"]);
		expect(rows[2]).toMatchObject({ start: false, current: true });
		expect(rows[3]).toMatchObject({ start: true, current: false });
	});
	test("nothing expands without efforts or for a model without any", () => {
		expect(buildModelRows(entries, "claude:a")).toHaveLength(3);
		expect(buildModelRows(entries, "claude:c", efforts)).toHaveLength(3);
	});
});
