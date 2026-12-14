import { describe, expect, test } from "bun:test";
import { closeChoices, closeTarget, dirChoices, openTarget, slashCompletes } from "../src/openDir.ts";

// Folder listings by root-relative path, for dirChoices.
const listings: Record<string, string[]> = { "": ["src", "Scripts", "lib"], a: ["b", "c"] };
const list = async (path: string) => ({ dirs: listings[path] ?? [] });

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

describe("closeTarget", () => {
	const open = ["/r", "/r/a", "/r/a/b/", "/r/c"];
	test("defaults to this chat's folder", () => {
		expect(closeTarget("/r", "/r/a", undefined, open)).toEqual({ folder: "/r/a" });
		expect(closeTarget("/r", "/r/a/b", undefined, open)).toEqual({ folder: "/r/a/b/" });
	});
	test("resolves relative, root-prefixed and parent paths", () => {
		expect(closeTarget("/r", "/r/a", "b", open)).toEqual({ folder: "/r/a/b/" });
		expect(closeTarget("/r", "/r/a", "b/", open)).toEqual({ folder: "/r/a/b/" });
		expect(closeTarget("/r", "/r/a", "/c", open)).toEqual({ folder: "/r/c" });
		expect(closeTarget("/r", "/r/a", "..", open)).toEqual({ folder: "/r" });
		expect(closeTarget("/r", "/r/a", "/", open)).toEqual({ folder: "/r" });
	});
	test("errors", () => {
		expect(closeTarget("/r", "/r/a", "../..", open)).toEqual({ error: "That folder is outside the workspace." });
		expect(closeTarget("/r", "/r/a", "x", open)).toEqual({ error: "That folder isn't open." });
		expect(closeTarget("/r", undefined, undefined, open)).toEqual({ error: "No chat is open." });
	});
});

describe("closeChoices", () => {
	const open = ["/r", "/r/a", "/r/a/b", "/r/c", "/elsewhere"];
	test("lists the other open folders inside the root", () => {
		expect(closeChoices("/r", "/r/a", open, "")).toEqual([
			{ name: "/", hint: "/r" },
			{ name: "b", hint: "/r/a/b" },
			{ name: "/c", hint: "/r/c" },
		]);
	});
	test("filters by what is typed, in any case", () => {
		expect(closeChoices("/r", "/r/a", open, "B")).toEqual([{ name: "b", hint: "/r/a/b" }]);
		expect(closeChoices("/r", "/r/a", open, "/c")).toEqual([{ name: "/c", hint: "/r/c" }]);
	});
	test("relative to this chat's folder when it is the root", () => {
		expect(closeChoices("/r", "/r", open, "").map((c) => c.name)).toEqual(["a", "a/b", "c"]);
	});
});
