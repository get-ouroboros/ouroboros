import { describe, expect, mock, test } from "bun:test";

// openDir pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
mock.module("../src/connection.ts", () => ({ sessionId: undefined, switchSession: () => {}, isOnline: () => true, send: () => {} }));
// Folder listings by root-relative path, for dirChoices.
const listings: Record<string, string[]> = { "": ["src", "Scripts", "lib"], a: ["b", "c"] };
const list = async (path: string) => ({ dirs: listings[path] ?? [] });
const { dirChoices, openTarget, slashCompletes } = await import("../src/openDir.ts");

/** dirChoices once its listing has loaded. */
async function choices(cwd: string, raw: string) {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (!dirChoices("/r", cwd, raw, resolve, list).length) await promise;
	return dirChoices("/r", cwd, raw, () => {}, list);
}

describe("openTarget", () => {
	test("relative to the session's folder", () => {
		expect(openTarget("/r", "/r/a", "b/c/")).toBe("/r/a/b/c");
		expect(openTarget("/r", "/r/a/b", "../c")).toBe("/r/a/c");
		expect(openTarget("/r", "/r/a", "./..")).toBe("/r");
		expect(openTarget("/r", "/r/a", "/x")).toBe("/r/x");
	});
	test("relative to the root when the folder is outside it or unknown", () => {
		expect(openTarget("/r", "/elsewhere", "b")).toBe("/r/b");
		expect(openTarget("/r/", undefined, "b")).toBe("/r/b");
		expect(openTarget("/", "/", "a")).toBe("/a");
	});
	test("refuses to leave the root", () => {
		expect(openTarget("/r", "/r", "..")).toBeUndefined();
		expect(openTarget("/r", "/r/a", "../../b")).toBeUndefined();
	});
});

describe("dirChoices", () => {
	test("names matching folders without a trailing slash, keeping the typed parent", async () => {
		expect(await choices("/r", "s")).toEqual([
			{ name: "src", hint: "/r/src" },
			{ name: "Scripts", hint: "/r/Scripts" },
		]);
		expect(await choices("/r", "a/")).toEqual([
			{ name: "a/b", hint: "/r/a/b" },
			{ name: "a/c", hint: "/r/a/c" },
		]);
		expect(await choices("/r/a", "../l")).toEqual([{ name: "../lib", hint: "/r/lib" }]);
	});
});

describe("slashCompletes", () => {
	test("after part of a folder name, or after a slash", () => {
		expect(slashCompletes("/open sr")).toBe(true);
		expect(slashCompletes("/open packages/w")).toBe(true);
		expect(slashCompletes("/open packages/")).toBe(true);
		expect(slashCompletes("/open .gi")).toBe(true);
	});
	test("not after a space, or a . or .. segment", () => {
		expect(slashCompletes("/open ")).toBe(false);
		expect(slashCompletes("/open .")).toBe(false);
		expect(slashCompletes("/open ..")).toBe(false);
		expect(slashCompletes("/open a/..")).toBe(false);
	});
});
