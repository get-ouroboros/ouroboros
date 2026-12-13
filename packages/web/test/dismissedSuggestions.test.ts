import { beforeEach, describe, expect, test } from "bun:test";

(globalThis as { document?: unknown }).document ??= { title: "" };
const store = new Map<string, string>();
globalThis.localStorage = {
	get length() {
		return store.size;
	},
	key: (i: number) => [...store.keys()][i] ?? null,
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, String(v)),
	removeItem: (k: string) => void store.delete(k),
	clear: () => store.clear(),
} as Storage;

const { dismissSuggestion, isSuggestionDismissed, pruneDismissedSuggestions, suggestionKey } = await import("../src/dismissedSuggestions.ts");

beforeEach(() => store.clear());

describe("suggestionKey", () => {
	test("is stable and tells prompts, turns and roles apart", () => {
		expect(suggestionKey("builder", 3, "do x")).toBe(suggestionKey("builder", 3, "do x"));
		expect(suggestionKey("builder", 3, "do x")).not.toBe(suggestionKey("builder", 3, "do y"));
		expect(suggestionKey("builder", 3, "do x")).not.toBe(suggestionKey("builder", 4, "do x"));
		expect(suggestionKey("builder", 3, "do x")).not.toBe(suggestionKey("simplifier", 3, "do x"));
	});
});

describe("dismissals", () => {
	test("are remembered per session", () => {
		const k = suggestionKey("builder", 1, "p");
		expect(isSuggestionDismissed("a", k)).toBe(false);
		dismissSuggestion("a", k);
		expect(isSuggestionDismissed("a", k)).toBe(true);
		expect(isSuggestionDismissed("b", k)).toBe(false);
	});

	test("are not stored without a session", () => {
		dismissSuggestion(undefined, "k");
		expect(isSuggestionDismissed(undefined, "k")).toBe(false);
		expect(store.size).toBe(0);
	});

	test("of sessions that are gone are pruned", () => {
		dismissSuggestion("a", "k");
		dismissSuggestion("b", "k");
		store.set("draft:a", "{}");
		pruneDismissedSuggestions(["a"]);
		expect(isSuggestionDismissed("a", "k")).toBe(true);
		expect(isSuggestionDismissed("b", "k")).toBe(false);
		expect(store.has("draft:a")).toBe(true);
	});
});
