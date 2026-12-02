import { describe, expect, test } from "bun:test";
import { contextBreakdown, contextLevel, contextPercent, contextTitle, contextTokens, contextUsed, contextWindow, formatTokens } from "@zolbooo/ouroboros-protocol/context";
import { subagentContext, subagentEffort } from "../src/backends/claude.ts";

describe("contextUsed", () => {
	test("sums fresh, cache-written, cache-read input and output", () => {
		expect(contextUsed({ input_tokens: 10, cache_creation_input_tokens: 2000, cache_read_input_tokens: 80_000, output_tokens: 500 })).toBe(82_510);
	});
	test("treats null and missing counts as zero", () => {
		expect(contextUsed({ input_tokens: 5, cache_creation_input_tokens: null })).toBe(5);
	});
	test("undefined without any counts", () => {
		expect(contextUsed(undefined)).toBeUndefined();
		expect(contextUsed({})).toBeUndefined();
	});
});

describe("contextWindow", () => {
	test("uses the window the SDK reported for the model", () => {
		expect(contextWindow("claude-opus-5-5", { "claude-opus-5-5": { contextWindow: 500_000 } })).toBe(500_000);
	});
	test("an alias takes the largest reported window", () => {
		expect(contextWindow("opus", { "claude-haiku-4-5": { contextWindow: 200_000 }, "claude-opus-5-5": { contextWindow: 1_000_000 } })).toBe(1_000_000);
	});
	test("falls back by model id", () => {
		expect(contextWindow("opus")).toBe(200_000);
		expect(contextWindow("opus[1m]")).toBe(1_000_000);
		expect(contextWindow("claude-sonnet-4-5[1M]", {})).toBe(1_000_000);
		expect(contextWindow("opus", { x: { contextWindow: 0 } })).toBe(200_000);
	});
});

describe("display", () => {
	test("percent is rounded and clamped", () => {
		expect(contextPercent({ used: 84_000, size: 200_000 })).toBe(42);
		expect(contextPercent({ used: 300_000, size: 200_000 })).toBe(100);
		expect(contextPercent({ used: 1, size: 0 })).toBe(0);
	});
	test("level thresholds", () => {
		expect(contextLevel({ used: 139_999, size: 200_000 })).toBe("ok");
		expect(contextLevel({ used: 140_000, size: 200_000 })).toBe("warn");
		expect(contextLevel({ used: 180_000, size: 200_000 })).toBe("danger");
	});
	test("token formatting and title", () => {
		expect(formatTokens(950)).toBe("950");
		expect(formatTokens(84_321)).toBe("84k");
		expect(formatTokens(999_800)).toBe("1M");
		expect(formatTokens(1_250_000)).toBe("1.3M");
		expect(contextTitle({ used: 84_000, size: 200_000 })).toBe("84k / 200k tokens of context used");
	});
});

describe("context breakdown", () => {
	test("contextTokens splits a usage into its parts, absent counts as 0", () => {
		expect(contextTokens({ input_tokens: 10, cache_read_input_tokens: 80_000, output_tokens: 500 })).toEqual({ input: 10, cacheWrite: 0, cacheRead: 80_000, output: 500 });
		expect(contextTokens({})).toBeUndefined();
	});
	test("contextBreakdown prefers categories, else the token parts, dropping empty rows", () => {
		expect(contextBreakdown({ used: 5, size: 10, categories: [{ name: "Messages", tokens: 5 }, { name: "Skills", tokens: 0 }] })).toEqual([{ name: "Messages", tokens: 5 }]);
		expect(contextBreakdown({ used: 7, size: 10, tokens: { input: 2, cacheWrite: 0, cacheRead: 4, output: 1 } }).map((r) => r.tokens)).toEqual([4, 2, 1]);
		expect(contextBreakdown({ used: 1, size: 10 })).toEqual([]);
	});
});

describe("subagentContext", () => {
	test("reports a subagent's own context with its model, deduped per subagent", () => {
		const last = new Map<string, number>();
		const usage = { input_tokens: 10, cache_read_input_tokens: 5000, output_tokens: 90 };
		expect(subagentContext("t1", "claude-haiku-5-5", usage, last)).toEqual({ type: "context", parentId: "t1", model: "claude-haiku-5-5", used: 5100, size: 200_000, tokens: { input: 10, cacheWrite: 0, cacheRead: 5000, output: 90 } });
		expect(subagentContext("t1", "claude-haiku-5-5", usage, last)).toBeUndefined();
		expect(subagentContext("t2", "claude-haiku-5-5", usage, last)?.parentId).toBe("t2");
		expect(subagentContext("t1", "claude-haiku-5-5", { ...usage, output_tokens: 100 }, last)?.used).toBe(5110);
		expect(subagentContext("t3", undefined, {}, last)).toBeUndefined();
		expect(subagentContext("t4", "claude-opus-5-5", usage, last, "high")?.effort).toBe("high");
	});
});

describe("subagentEffort", () => {
	const agents = { implementer: { description: "d", prompt: "p", effort: "low" as const }, plain: { description: "d", prompt: "p" } };
	test("uses the agent definition's effort, else the session's", () => {
		expect(subagentEffort(agents, "implementer", "high")).toBe("low");
		expect(subagentEffort(agents, "plain", "high")).toBe("high");
		expect(subagentEffort(agents, "general-purpose", "high")).toBe("high");
		expect(subagentEffort(undefined, undefined, "medium")).toBe("medium");
	});
});
