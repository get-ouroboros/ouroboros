import { describe, expect, test } from "bun:test";
import { createDirStore, MAX_DIRS } from "../../src/web/dirState.ts";

const keys = { dirs: "dirs", open: "open", height: "height" };

function setup(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
	return { data, store: createDirStore(storage, keys, 280) };
}

describe("last used fallback", () => {
	test("defaults when nothing is stored", () => {
		expect(setup().store.get("/a")).toEqual({ open: false, height: 280 });
	});

	test("reads the legacy global values, ignoring a bad height", () => {
		expect(setup({ open: "open", height: "400" }).store.get("/a")).toEqual({ open: true, height: 400 });
		expect(setup({ open: "closed", height: "-3" }).store.get()).toEqual({ open: false, height: 280 });
	});

	test("set updates the last used values, so a new directory starts from them", () => {
		const { store } = setup();
		store.set("/a", { open: true, height: 350 });
		expect(store.get("/b")).toEqual({ open: true, height: 350 });
	});

	test("set without a directory only updates the last used values", () => {
		const { data, store } = setup();
		store.set(undefined, { open: true, height: 300 });
		expect(data.has("dirs")).toBe(false);
		expect(store.get()).toEqual({ open: true, height: 300 });
	});
});

describe("per-directory records", () => {
	test("tolerates corrupt and malformed data", () => {
		for (const dirs of ["{nope", "[1]", "5"]) expect(setup({ dirs, height: "300" }).store.get("/a")).toEqual({ open: false, height: 300 });
		const dirs = JSON.stringify({ "/a": { open: true, height: 300 }, "/b": { open: "yes", height: 300 }, "/c": { open: true, height: -1 }, "/d": null });
		const { store } = setup({ dirs });
		expect(store.get("/a")).toEqual({ open: true, height: 300 });
		expect(store.get("/b")).toEqual({ open: false, height: 280 });
		expect(store.get("/c")).toEqual({ open: false, height: 280 });
	});

	test("keeps each directory's own record", () => {
		const { store } = setup();
		store.set("/a", { open: true, height: 400 });
		store.set("/b", { open: false, height: 200 });
		expect(store.get("/a")).toEqual({ open: true, height: 400 });
		expect(store.get("/b")).toEqual({ open: false, height: 200 });
	});

	test("setting touches the directory as most recent", () => {
		const { data, store } = setup();
		store.set("/a", { open: false, height: 280 });
		store.set("/b", { open: false, height: 280 });
		store.set("/a", { open: true, height: 200 });
		expect(Object.keys(JSON.parse(data.get("dirs")!))).toEqual(["/b", "/a"]);
	});

	test("drops the least recently used beyond the cap", () => {
		const { data, store } = setup();
		for (let i = 0; i < MAX_DIRS + 5; i++) store.set(`/d${i}`, { open: true, height: 300 + i });
		const saved = JSON.parse(data.get("dirs")!);
		expect(Object.keys(saved).length).toBe(MAX_DIRS);
		expect(saved["/d0"]).toBeUndefined();
		expect(saved["/d5"]).toEqual({ open: true, height: 305 });
	});
});
