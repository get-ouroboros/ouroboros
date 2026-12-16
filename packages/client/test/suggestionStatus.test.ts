import { beforeEach, describe, expect, test } from "bun:test";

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

const { markSuggestion, pruneSuggestions, suggestionStatus } = await import("../src/suggestionStatus.ts");

const ref = (prompt = "p", turn = 1, role = "builder") => ({ role, turn, prompt });

beforeEach(() => store.clear());

describe("suggestion status", () => {
	test("tells prompts, turns and roles apart", () => {
		markSuggestion("a", ref("do x", 3), "dismissed");
		expect(suggestionStatus("a", ref("do x", 3))).toBe("dismissed");
		expect(suggestionStatus("a", ref("do y", 3))).toBeUndefined();
		expect(suggestionStatus("a", ref("do x", 4))).toBeUndefined();
		expect(suggestionStatus("a", ref("do x", 3, "simplifier"))).toBeUndefined();
	});

	test("is remembered per session", () => {
		expect(suggestionStatus("a", ref())).toBeUndefined();
		markSuggestion("a", ref(), "accepted");
		markSuggestion("a", ref(), "accepted");
		expect(suggestionStatus("a", ref())).toBe("accepted");
		expect(suggestionStatus("b", ref())).toBeUndefined();
	});

	test("holds one status at a time", () => {
		markSuggestion("a", ref(), "accepted");
		markSuggestion("a", ref(), "dismissed");
		expect(suggestionStatus("a", ref())).toBe("dismissed");
		expect([...store.keys()].some((k) => k.includes("suggestion-accepted:"))).toBe(false);
		markSuggestion("a", ref(), "accepted");
		expect(suggestionStatus("a", ref())).toBe("accepted");
	});

	test("is not stored without a session", () => {
		markSuggestion(undefined, ref(), "dismissed");
		expect(suggestionStatus(undefined, ref())).toBeUndefined();
		expect(store.size).toBe(0);
	});

	test("of sessions that are gone is pruned", () => {
		markSuggestion("a", ref(), "dismissed");
		markSuggestion("b", ref(), "dismissed");
		markSuggestion("b", ref("q"), "accepted");
		store.set("draft:a", "{}");
		pruneSuggestions(["a"]);
		expect(suggestionStatus("a", ref())).toBe("dismissed");
		expect(suggestionStatus("b", ref())).toBeUndefined();
		expect(suggestionStatus("b", ref("q"))).toBeUndefined();
		expect(store.has("draft:a")).toBe(true);
	});
});
