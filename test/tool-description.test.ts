import { expect, test } from "bun:test";
import { toolDescription } from "../src/backends/tool-detail.ts";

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
