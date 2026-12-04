import { describe, expect, mock, test } from "bun:test";

// openDir pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
mock.module("../src/connection.ts", () => ({ sessionId: undefined, switchSession: () => {}, isOnline: () => true, send: () => {} }));
const { openTarget } = await import("../src/openDir.ts");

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
