import { describe, expect, test } from "bun:test";
import { isTextEntry, stopPane } from "../src/stopKeys.ts";

describe("isTextEntry", () => {
	test("text fields take Ctrl+C for themselves", () => {
		expect(isTextEntry({ tagName: "TEXTAREA" })).toBe(true);
		expect(isTextEntry({ tagName: "SELECT" })).toBe(true);
		expect(isTextEntry({ tagName: "INPUT", type: "text" })).toBe(true);
		expect(isTextEntry({ tagName: "INPUT", type: "search" })).toBe(true);
		expect(isTextEntry({ tagName: "DIV", isContentEditable: true })).toBe(true);
	});

	test("buttons, links, checkboxes and the body don't", () => {
		expect(isTextEntry(null)).toBe(false);
		expect(isTextEntry({ tagName: "BODY", isContentEditable: false })).toBe(false);
		expect(isTextEntry({ tagName: "BUTTON", isContentEditable: false })).toBe(false);
		expect(isTextEntry({ tagName: "A", isContentEditable: false })).toBe(false);
		expect(isTextEntry({ tagName: "INPUT", type: "checkbox" })).toBe(false);
	});
});

describe("stopPane", () => {
	const busy = new Set(["reviewer"]);
	const isBusy = (p: string) => busy.has(p);

	test("the pane last used wins", () => {
		expect(stopPane(["builder", "reviewer"], "builder", isBusy)).toBe("builder");
	});

	test("with no pane used yet, or a stale one, a busy pane, else the first", () => {
		expect(stopPane(["builder", "reviewer"], undefined, isBusy)).toBe("reviewer");
		expect(stopPane(["builder", "reviewer"], "gone", isBusy)).toBe("reviewer");
		expect(stopPane(["builder", "simplifier"], undefined, isBusy)).toBe("builder");
	});

	test("a lone stoppable pane, and none", () => {
		expect(stopPane(["builder"], "reviewer", isBusy)).toBe("builder");
		expect(stopPane([], "builder", isBusy)).toBeUndefined();
	});
});
