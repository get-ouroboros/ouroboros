import { describe, expect, test } from "bun:test";
import type { FeedbackEntry } from "@zolbooo/ouroboros-protocol";

// feedback pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
const { mock } = await import("bun:test");
mock.module("../src/connection.ts", () => ({ send: () => {} }));
const { unseenCount } = await import("../src/feedback.ts");

const entry = (at: string): FeedbackEntry => ({
	id: at,
	at,
	category: "friction",
	title: "t",
	details: "d",
	role: "builder",
	kind: "claude",
	model: "m",
});

describe("unseenCount", () => {
	const entries = [entry("2026-01-01T00:00:00.000Z"), entry("2026-01-02T00:00:00.000Z"), entry("2026-01-03T00:00:00.000Z")];

	test("nothing seen counts every entry", () => {
		expect(unseenCount(entries, "")).toBe(3);
	});

	test("counts only entries after the newest seen", () => {
		expect(unseenCount(entries, "2026-01-01T00:00:00.000Z")).toBe(2);
		expect(unseenCount(entries, "2026-01-02T12:00:00.000Z")).toBe(1);
	});

	test("all seen counts none", () => {
		expect(unseenCount(entries, "2026-01-03T00:00:00.000Z")).toBe(0);
		expect(unseenCount([], "")).toBe(0);
	});
});
