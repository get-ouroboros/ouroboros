import { describe, expect, test } from "bun:test";
import { callInput, toolDescription } from "../src/backends/tool-detail.ts";

test("toolDescription returns the input's description on one line", () => {
	expect(toolDescription({ command: "git status", description: "Show  working\ntree status" }, "git status")).toBe("Show working tree status");
});

test("toolDescription skips missing, empty or summary-repeating descriptions", () => {
	expect(toolDescription({ command: "ls" }, "ls")).toBeUndefined();
	expect(toolDescription({ description: "  " })).toBeUndefined();
	expect(toolDescription({ description: 42 })).toBeUndefined();
	expect(toolDescription({ description: "Fix the bug", prompt: "..." }, "Fix the bug")).toBeUndefined();
	expect(toolDescription(null)).toBeUndefined();
});

describe("callInput", () => {
	const long = "x".repeat(10_000);
	test("keeps an Agent/Task prompt and a hand-back message whole", () => {
		expect((callInput("Agent", { prompt: long, description: long }) as { prompt: string }).prompt).toBe(long);
		expect((callInput("Task", { prompt: long }) as { prompt: string }).prompt).toBe(long);
		expect((callInput("SubagentHandback", { message: long }) as { message: string }).message).toBe(long);
		expect((callInput("Agent", { description: long }) as { description: string }).description.length).toBeLessThan(long.length);
		expect((callInput("Bash", { prompt: long }) as { prompt: string }).prompt.length).toBeLessThan(long.length);
	});
});
