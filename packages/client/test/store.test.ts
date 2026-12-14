import { afterEach, describe, expect, test } from "bun:test";
import { appName, pref, setAppName, setStorage, storageKey } from "../src/store.ts";

/** A Storage kept in a map. */
function memory(): Storage {
	const m = new Map<string, string>();
	return {
		get length() {
			return m.size;
		},
		key: (i: number) => [...m.keys()][i] ?? null,
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => void m.set(k, String(v)),
		removeItem: (k: string) => void m.delete(k),
		clear: () => m.clear(),
	};
}

afterEach(() => {
	setAppName("");
	setStorage(undefined);
});

describe("storageKey", () => {
	test("is unchanged for ouroboros and scoped to any other app", () => {
		expect(storageKey("ouroboros.x")).toBe("ouroboros.x");
		setAppName("Meta Learn");
		expect(appName()).toBe("Meta Learn");
		expect(storageKey("ouroboros.x")).toBe("meta-learn.x");
		expect(storageKey("draft:")).toBe("meta-learn.draft:");
	});
});

describe("pref", () => {
	test("resolves its key when read or written, so one made before setAppName follows it", () => {
		const store = memory();
		setStorage(store);
		const p = pref("ouroboros.side", "open", ["open", "collapsed"] as const);
		setAppName("Other");
		p.set("collapsed");
		expect(store.getItem("other.side")).toBe("collapsed");
		expect(p.get()).toBe("collapsed");
	});

	test("falls back for a missing or unknown value", () => {
		const store = memory();
		setStorage(store);
		const p = pref("k", "a", ["a", "b"] as const);
		expect(p.get()).toBe("a");
		store.setItem("k", "zzz");
		expect(p.get()).toBe("a");
	});
});
