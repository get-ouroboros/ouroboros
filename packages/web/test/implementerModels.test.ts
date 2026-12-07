import { expect, test } from "bun:test";
import { completeImplementer, implementerModelChoices, implementerModelName } from "../src/implementerModels.ts";

const listed = [
	{ id: "default", name: "Default" },
	{ id: "opus", name: "Opus" },
	{ id: "opus[1m]", name: "Opus (1M)" },
	{ id: "claude-opus-5-5", name: "Opus 5.5" },
	{ id: "claude-sonnet-5-5", name: "" },
];
const names = (cs: { name: string }[]) => cs.map((c) => c.name);
const cur = { model: "sonnet", effort: "medium" } as const;

test("empty typed lists aliases, then listed, then current", () => {
	expect(names(implementerModelChoices("", "claude-custom-1", listed))).toEqual(["inherit", "fable", "opus", "sonnet", "haiku", "claude-opus-5-5", "claude-sonnet-5-5", "claude-custom-1"]);
});

test("invalid listed ids and alias duplicates are skipped", () => {
	const ns = names(implementerModelChoices("", "sonnet", listed));
	expect(ns.filter((n) => n === "opus")).toHaveLength(1);
	expect(ns).not.toContain("default");
	expect(ns).not.toContain("opus[1m]");
});

test("hints carry the label and mark the current model", () => {
	const cs = implementerModelChoices("", "claude-custom-1", []);
	expect(cs.at(-1)).toEqual({ name: "claude-custom-1", hint: "Custom 1 (current)" });
	expect(cs.filter((c) => c.hint.endsWith("(current)"))).toHaveLength(1);
});

test("matches labels, ranking id prefixes before label prefixes before substrings", () => {
	expect(names(implementerModelChoices("same", "sonnet", listed))).toEqual(["inherit"]);
	expect(names(implementerModelChoices("s", "sonnet", listed))[0]).toBe("sonnet");
	expect(names(implementerModelChoices("son", "sonnet", listed))).toEqual(["sonnet", "claude-sonnet-5-5"]);
	expect(names(implementerModelChoices("5", "sonnet", [{ id: "claude-x-5", name: "X" }, { id: "claude-5-y", name: "5 Y" }]))).toEqual(["claude-5-y", "claude-x-5"]);
});

test("implementerModelName: alias label, listed name, prettified id", () => {
	expect(implementerModelName("inherit", listed)).toBe("Same as builder");
	expect(implementerModelName("claude-opus-5-5", listed)).toBe("Opus 5.5");
	expect(implementerModelName("claude-sonnet-5-5", listed)).toBe("Sonnet 5.5");
	expect(implementerModelName("claude-custom-1")).toBe("Custom 1");
	// The server's static fallback names a model by its id: prettify it.
	expect(implementerModelName("claude-opus-5-5", [{ id: "claude-opus-5-5", name: "claude-opus-5-5" }])).toBe("Opus 5.5");
	expect(implementerModelName("claude-opus-5-5", [{ id: "Claude-Opus-5-5", name: "Opus Custom" }])).toBe("Opus Custom");
	// ...and matches by that label.
	expect(implementerModelChoices("5.5", "sonnet", [{ id: "claude-opus-5-5", name: "claude-opus-5-5" }])).toEqual([{ name: "claude-opus-5-5", hint: "Opus 5.5" }]);
});

test("/implementer's first word: effort prefixes rank with model id prefixes", () => {
	expect(names(completeImplementer("l", cur, listed))[0]).toBe("low");
	expect(names(completeImplementer("m", cur, listed)).slice(0, 2)).toEqual(["medium", "max"]);
	expect(names(completeImplementer("s", cur, listed))[0]).toBe("sonnet");
	expect(names(completeImplementer("h", cur, listed)).slice(0, 2)).toEqual(["haiku", "high"]);
	expect(names(completeImplementer("", cur, listed))[0]).toBe("inherit");
	expect(completeImplementer("medium", cur, listed).find((c) => c.name === "medium")?.hint).toBe("Effort (current)");
});

test("/implementer <model> <effort>", () => {
	expect(names(completeImplementer("opus h", cur, listed))).toEqual(["opus high"]);
	expect(completeImplementer("sonnet ", cur, listed).find((c) => c.name === "sonnet medium")?.hint).toBe("Sonnet · medium (current)");
	expect(completeImplementer("opus medium", cur, listed)[0]?.hint).toBe("Opus · medium");
	expect(completeImplementer("nope ", cur, listed)).toEqual([]);
	expect(completeImplementer("opus high x", cur, listed)).toEqual([]);
});
