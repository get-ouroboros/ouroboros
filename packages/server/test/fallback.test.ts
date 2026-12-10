import { expect, test } from "bun:test";
import { isModelUnavailable, runWithFallback } from "../src/backends/fallback.ts";

const noHop = () => {
	throw new Error("no hop expected");
};
const unavailable = (m: string) => new Error(`Claude turn failed: model ${m} is not available for your organization`);

test("isModelUnavailable recognizes model access, not-found and overload errors only", () => {
	expect(isModelUnavailable(unavailable("claude-mythos-5-2"))).toBe(true);
	expect(isModelUnavailable(new Error('API Error: 404 {"type":"not_found_error","message":"model: claude-mythos-5-2"}'))).toBe(true);
	expect(isModelUnavailable(new Error("Overloaded"))).toBe(true);
	expect(isModelUnavailable(new Error("Your organization does not have access to this model"))).toBe(true);
	expect(isModelUnavailable(new Error("Claude turn failed: tool crashed"))).toBe(false);
});

test("runWithFallback walks the chain until a model works, reporting each hop", async () => {
	const tried: string[] = [];
	const hops: string[] = [];
	const result = await runWithFallback(
		"claude-mythos-5-2",
		["claude-fable-5-2", "claude-opus-5-5"],
		async (model) => {
			tried.push(model);
			if (model !== "claude-opus-5-5") throw unavailable(model);
			return "done";
		},
		(from, to) => hops.push(`${from} unavailable, falling back to ${to}`),
	);
	expect(result).toBe("done");
	expect(tried).toEqual(["claude-mythos-5-2", "claude-fable-5-2", "claude-opus-5-5"]);
	expect(hops).toEqual(["claude-mythos-5-2 unavailable, falling back to claude-fable-5-2", "claude-fable-5-2 unavailable, falling back to claude-opus-5-5"]);
});

test("runWithFallback does not retry after output, on other errors, or past the chain's end", async () => {
	await expect(runWithFallback("a", ["b"], async (_m, produced) => (produced(), Promise.reject(unavailable("a"))), noHop)).rejects.toThrow(/not available/);
	await expect(runWithFallback("a", ["b"], async () => Promise.reject(new Error("tool crashed")), noHop)).rejects.toThrow(/tool crashed/);
	await expect(runWithFallback("a", [], async () => Promise.reject(unavailable("a")), noHop)).rejects.toThrow(/not available/);
});

test("parseModelSpec sends opencode specs to the agy backend, keeping the prefix", async () => {
	const { parseModelSpec } = await import("../src/backends/index.ts");
	expect(parseModelSpec("opencode:google-ai-plan/gemini-4-neon-high")).toEqual({ kind: "agy", model: "opencode:google-ai-plan/gemini-4-neon-high" });
	expect(parseModelSpec("agy:opencode:google-ai-plan/gemini-4-neon-high")).toEqual({ kind: "agy", model: "opencode:google-ai-plan/gemini-4-neon-high" });
	expect(parseModelSpec("gemini-4-neon-high")).toEqual({ kind: "agy", model: "gemini-4-neon-high" });
	expect(parseModelSpec("claude:opus")).toEqual({ kind: "claude", model: "opus" });
});
