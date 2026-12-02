import { describe, expect, test } from "bun:test";
import { contextLevel, contextPercent, contextTitle, contextUsed, contextWindow, formatTokens } from "../src/context.ts";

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
