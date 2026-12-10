import { expect, test } from "bun:test";
import { agyBaseOf, customSpec, filterEntries, modelEntries, readOnlyCanRun } from "../src/modelSearch.ts";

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
