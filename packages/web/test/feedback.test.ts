import { describe, expect, test } from "bun:test";
import type { FeedbackEntry } from "@get-ouroboros/ouroboros-protocol";

// feedback pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
const { mock } = await import("bun:test");
mock.module("../src/connection.ts", () => ({ sessionId: undefined, switchSession: () => {}, isOnline: () => true, send: () => {} }));
mock.module("../src/sidebar.ts", () => ({ newSession: () => {}, openFolder: () => undefined }));
const { feedbackMarkdown, feedbackMeta, unseenCount } = await import("../src/feedback.ts");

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

	test("dismissed entries are not counted", () => {
		const dismissed = { ...entry("2026-01-04T00:00:00.000Z"), dismissed: "2026-01-04T01:00:00.000Z" };
		expect(unseenCount([...entries, dismissed], "")).toBe(3);
	});

	test("all seen counts none", () => {
		expect(unseenCount(entries, "2026-01-03T00:00:00.000Z")).toBe(0);
		expect(unseenCount([], "")).toBe(0);
	});
});

describe("feedbackMeta", () => {
	const at = "2026-01-01T00:00:00.000Z";
	const time = new Date(at).toLocaleString();

	test("the session agent's entry shows its role and model", () => {
		expect(feedbackMeta(entry(at))).toBe(`Builder · claude:m · ${time}`);
	});

	test("a subagent's entry names it after the role, with its own model or else the session's", () => {
		expect(feedbackMeta({ ...entry(at), subagent: "implementer", subagentModel: "opus" })).toBe(`Builder › implementer · claude:opus · ${time}`);
		expect(feedbackMeta({ ...entry(at), subagent: "recon" })).toBe(`Builder › recon · claude:m · ${time}`);
	});
});

describe("feedbackMarkdown", () => {
	const at = "2026-01-01T00:00:00.000Z";
	const time = new Date(at).toLocaleString();

	test("puts the category and meta line under the title, then the details", () => {
		expect(feedbackMarkdown(entry(at))).toBe(`## t\n\nfriction · Builder · claude:m · ${time}\n\nd`);
	});

	test("adds the directory and the suggestion when the entry has them", () => {
		expect(feedbackMarkdown({ ...entry(at), cwd: "/w/app", suggestion: "s" })).toBe(
			`## t\n\nfriction · Builder · claude:m · ${time} · /w/app\n\nd\n\n### Suggestion\n\ns`,
		);
	});
});
