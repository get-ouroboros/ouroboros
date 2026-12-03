import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEEDBACK_LIMITS, type FeedbackEntry, type FeedbackReport } from "@zolbooo/ouroboros-protocol/types";
import { FeedbackStore, feedbackPath, parseFeedbackInput } from "../src/feedback.ts";
import { feedbackTool } from "../src/backends/feedback-tool.ts";

const dirs: string[] = [];
const tmpFile = () => {
	const d = mkdtempSync(join(tmpdir(), "ouro-feedback-"));
	dirs.push(d);
	return join(d, "nested", "feedback.jsonl");
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const report: FeedbackReport = { category: "bug", title: "Grep failed", details: "It timed out on a large repo.", role: "builder", kind: "claude", model: "claude-opus-5-5" };

test("add appends an entry that list reads back, creating the directory, and notifies subscribers", () => {
	const store = new FeedbackStore(tmpFile());
	const seen: FeedbackEntry[] = [];
	const off = store.subscribe((e) => seen.push(e));
	const entry = store.add({ ...report, suggestion: "  Add a timeout flag. ", sessionId: "s1", cwd: "/work" });
	expect(entry).toMatchObject({ ...report, suggestion: "Add a timeout flag.", sessionId: "s1", cwd: "/work" });
	expect(entry.id).toMatch(/^[0-9a-f]{12}$/);
	expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
	expect(seen).toEqual([entry]);
	expect(store.list()).toEqual([entry]);
	expect(new FeedbackStore(store.path).list()).toEqual([entry]);
	off();
	store.add(report);
	expect(seen).toHaveLength(1);
});

test("parseFeedbackInput trims, puts the title on one line, cuts long fields and drops an empty suggestion", () => {
	const long = parseFeedbackInput({
		category: "improvement",
		title: `  a\n\tb  ${"t".repeat(500)}`,
		details: "d".repeat(5000),
		suggestion: "s".repeat(3000),
		extra: 1,
	});
	expect(long.title.startsWith("a b t")).toBe(true);
	expect(long.title).toHaveLength(FEEDBACK_LIMITS.title);
	expect(long.title.endsWith("…")).toBe(true);
	expect(long.details).toHaveLength(FEEDBACK_LIMITS.details);
	expect(long.suggestion).toHaveLength(FEEDBACK_LIMITS.suggestion);
	expect(long).not.toHaveProperty("extra");
	expect(parseFeedbackInput({ category: "bug", title: "x", details: "y", suggestion: "   " })).toEqual({ category: "bug", title: "x", details: "y" });
	const exact = "d".repeat(FEEDBACK_LIMITS.details);
	expect(parseFeedbackInput({ category: "bug", title: "x", details: exact }).details).toBe(exact);
});

test("an unknown category or an empty title or details throws, and nothing is written", () => {
	const store = new FeedbackStore(tmpFile());
	expect(() => store.add({ ...report, category: "rant" as never })).toThrow(/category/);
	expect(() => store.add({ ...report, title: "  \n " })).toThrow(/title/);
	expect(() => store.add({ ...report, details: "" })).toThrow(/details/);
	expect(() => parseFeedbackInput(null)).toThrow(/category/);
	expect(store.list()).toEqual([]);
});

test("list gives [] for a missing file, skips malformed lines and keeps the newest `limit`", () => {
	const store = new FeedbackStore(tmpFile());
	expect(store.list()).toEqual([]);
	const a = store.add({ ...report, title: "a" });
	appendFileSync(store.path, "{broken\n\n[1]\n" + JSON.stringify({ id: "x", at: "now", title: "no details" }) + "\n");
	const b = store.add({ ...report, title: "b" });
	const c = store.add({ ...report, title: "c" });
	expect(store.list()).toEqual([a, b, c]);
	expect(store.list(2)).toEqual([b, c]);
});

test("feedbackPath honours $<APP>_FEEDBACK_FILE, else <APP>_HOME/feedback.jsonl", () => {
	const keys = ["MY_APP_HOME", "MY_APP_FEEDBACK_FILE"];
	const saved = keys.map((k) => process.env[k]);
	try {
		for (const k of keys) delete process.env[k];
		process.env.MY_APP_HOME = "/tmp/myhome";
		expect(feedbackPath("my-app")).toBe(join("/tmp/myhome", "feedback.jsonl"));
		process.env.MY_APP_FEEDBACK_FILE = "/tmp/f.jsonl";
		expect(feedbackPath("my-app")).toBe("/tmp/f.jsonl");
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
});

test("the feedback tool returns submit's text, and an error result (never a throw) when submit fails", async () => {
	const input = { category: "bug" as const, title: "t", details: "d", suggestion: undefined };
	const ok = await feedbackTool(async (i) => `got ${i.title}`).handler(input, {});
	expect(ok).toEqual({ content: [{ type: "text", text: "got t" }] });
	const bad = await feedbackTool(async () => {
		throw new Error("disk full");
	}).handler(input, {});
	expect(bad).toEqual({ content: [{ type: "text", text: "Feedback not recorded: disk full" }], isError: true });
});
