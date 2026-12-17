import { expect, test } from "bun:test";
import { toolIconKind } from "../src/toolIcons.ts";

test("the notify tool gets the bell, by label or by its MCP name", () => {
	expect(toolIconKind("Notify user")).toBe("bell");
	expect(toolIconKind("mcp__notify__notify_user")).toBe("bell");
	expect(toolIconKind("mcp__other__thing")).toBe("plug");
});
