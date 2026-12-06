import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FEEDBACK_LIMITS, type FeedbackEntry, type FeedbackReport } from "@get-ouroboros/ouroboros-protocol/types";
import { FeedbackStore, feedbackPath, parseFeedbackInput } from "../src/feedback.ts";
import { FEEDBACK_TOOL, FeedbackCallers, LIST_MAX, feedbackListTool, feedbackTool, formatFeedbackList } from "../src/backends/feedback-tool.ts";
import { toolUseIdOf } from "../src/backends/tool-callers.ts";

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
	let calls = 0;
	const off = store.subscribe(() => calls++);
	const entry = store.add({ ...report, suggestion: "  Add a timeout flag. ", sessionId: "s1", cwd: "/work" });
	expect(entry).toMatchObject({ ...report, suggestion: "Add a timeout flag.", sessionId: "s1", cwd: "/work" });
	expect(entry.id).toMatch(/^[0-9a-f]{12}$/);
	expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
	expect(calls).toBe(1);
	expect(store.list()).toEqual([entry]);
	expect(new FeedbackStore(store.path).list()).toEqual([entry]);
	off();
	store.add(report);
	expect(calls).toBe(1);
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
	const ids: (string | undefined)[] = [];
	const withId = feedbackTool(async (_, id) => (ids.push(id), "ok"));
	await withId.handler(input, { _meta: { "claudecode/toolUseId": "toolu_1" } });
	await withId.handler(input, {});
	expect(ids).toEqual(["toolu_1", undefined]);
	const bad = await feedbackTool(async () => {
		throw new Error("disk full");
	}).handler(input, {});
	expect(bad).toEqual({ content: [{ type: "text", text: "Feedback not recorded: disk full" }], isError: true });
});

test("toolUseIdOf reads the CLI's tool_use id from the handler's extra._meta", () => {
	expect(toolUseIdOf({ _meta: { "claudecode/toolUseId": "toolu_9" } })).toBe("toolu_9");
	for (const extra of [undefined, null, {}, { _meta: {} }, { _meta: { "claudecode/toolUseId": 3 } }, { _meta: { "claudecode/toolUseId": "" } }]) expect(toolUseIdOf(extra)).toBeUndefined();
});

const run = (c: FeedbackCallers, h: object) => c.hook(h as never, undefined, { signal: new AbortController().signal });

describe("FeedbackCallers", () => {
	const input = { category: "bug" as const, title: "t", details: "d" };
	const hookInput = (id: string, extra: Record<string, unknown> = {}, toolInput: unknown = input) => ({
		hook_event_name: "PreToolUse",
		session_id: "s",
		transcript_path: "/t",
		cwd: "/w",
		tool_name: FEEDBACK_TOOL,
		tool_input: toolInput,
		tool_use_id: id,
		...extra,
	});
	const agents = { implementer: { description: "", prompt: "", model: "opus" }, plain: { description: "", prompt: "" }, heir: { description: "", prompt: "", model: "inherit" } };

	test("a call noted from a subagent's hook is that subagent's, matched by tool_use id; the hook decides nothing", async () => {
		const c = new FeedbackCallers();
		expect(await run(c, hookInput("a", { agent_id: "ag1", agent_type: "implementer" }))).toEqual({});
		await run(c, hookInput("b")); // the session's own call, same input
		expect(c.subagentOf(input, "b", agents)).toBeUndefined();
		expect(c.subagentOf(input, "a", agents)).toEqual({ subagent: "implementer", subagentModel: "opus" });
		expect(c.subagentOf(input, "a", agents)).toBeUndefined(); // consumed
	});

	test("without a tool_use id the input matches, oldest first", async () => {
		const c = new FeedbackCallers();
		await run(c, hookInput("a", { agent_id: "ag1", agent_type: "recon" }));
		await run(c, hookInput("b", { agent_id: "ag2", agent_type: "implementer" }));
		await run(c, hookInput("c", {}, { ...input, title: "other" }));
		expect(c.subagentOf({ ...input, title: "other" }, undefined, agents)).toBeUndefined();
		expect(c.subagentOf(input, undefined, agents)).toEqual({ subagent: "recon" });
		expect(c.subagentOf(input, "unknown-id", agents)).toEqual({ subagent: "implementer", subagentModel: "opus" });
		expect(c.subagentOf(input, undefined, agents)).toBeUndefined();
	});

	test("agent_type without agent_id is the session's own agent (--agent), and other tools are ignored", async () => {
		const c = new FeedbackCallers();
		await run(c, hookInput("a", { agent_type: "implementer" }));
		await run(c, { ...hookInput("b", { agent_id: "ag1", agent_type: "recon" }), tool_name: "Bash" });
		expect(c.subagentOf(input, "a", agents)).toBeUndefined();
		expect(c.subagentOf(input, "b", agents)).toBeUndefined();
	});

	test("the model a subagent's replies reported wins; else a definition's concrete model; inherit or none leave it unset", async () => {
		const c = new FeedbackCallers();
		c.seen("ag1", "claude-sonnet-5-5");
		c.seen("ag2", "<synthetic>");
		const cases: [string, string, string | undefined][] = [
			["ag1", "implementer", "claude-sonnet-5-5"],
			["ag2", "implementer", "opus"],
			["ag3", "plain", undefined],
			["ag4", "heir", undefined],
			["ag5", "general-purpose", undefined],
		];
		for (const [agentId, type, model] of cases) {
			await run(c, hookInput(agentId, { agent_id: agentId, agent_type: type }));
			expect(c.subagentOf(input, agentId, agents)).toEqual({ subagent: type, ...(model && { subagentModel: model }) });
		}
		await run(c, hookInput("x", { agent_id: "ag6", agent_type: "implementer" }));
		expect(c.subagentOf(input, "x", undefined)).toEqual({ subagent: "implementer" });
	});
});

test("a subagent's fields are stored and read back; old lines without them still load", () => {
	const store = new FeedbackStore(tmpFile());
	const old = { id: "old1", at: "2026-01-01T00:00:00.000Z", ...report };
	mkdirSync(dirname(store.path), { recursive: true });
	appendFileSync(store.path, `${JSON.stringify(old)}\n`);
	const sub = store.add({ ...report, subagent: " implementer ", subagentModel: "opus" });
	expect(sub).toMatchObject({ subagent: "implementer", subagentModel: "opus" });
	const bare = store.add({ ...report, subagent: "recon" });
	expect(bare).not.toHaveProperty("subagentModel");
	const noSub = store.add({ ...report, subagent: "  ", subagentModel: "opus" });
	expect(noSub).not.toHaveProperty("subagent");
	expect(noSub).not.toHaveProperty("subagentModel");
	const long = store.add({ ...report, subagent: "x".repeat(500), subagentModel: "m".repeat(500) });
	expect(long.subagent).toHaveLength(FEEDBACK_LIMITS.subagent);
	expect(long.subagentModel).toHaveLength(FEEDBACK_LIMITS.subagentModel);
	appendFileSync(store.path, `${JSON.stringify({ ...old, id: "bad", subagent: 7, subagentModel: "x" })}\n`);
	const list = new FeedbackStore(store.path).list();
	expect(list.slice(0, 5)).toEqual([old, sub, bare, noSub, long]);
	expect(list[5]).toEqual({ ...old, id: "bad" });
});

const feedbackEntry = (i: number, over: Partial<FeedbackEntry> = {}): FeedbackEntry => ({
	id: `id${i}`, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), category: "bug", title: `T${i}`, details: `details ${i}`,
	role: "builder", kind: "claude", model: "m", sessionId: "sess", cwd: "/home/me", ...over,
});

describe("list_feedback", () => {
	test("lists newest first, capped, with a details snippet and no personal fields", () => {
		const many = Array.from({ length: LIST_MAX + 5 }, (_, i) => feedbackEntry(i));
		const lines = formatFeedbackList(many).split("\n").filter((l) => l.startsWith("["));
		expect(lines).toHaveLength(LIST_MAX);
		expect(lines[0]).toBe(`[id${LIST_MAX + 4}] (bug) T${LIST_MAX + 4}`);
		const text = formatFeedbackList([feedbackEntry(1, { details: "x".repeat(1000) })]);
		expect(text.length).toBeLessThan(300);
		expect(text).not.toContain("/home/me");
		expect(text).not.toContain("sess");
	});

	test("filters by query (case-insensitive, any text field) and category", () => {
		const es = [feedbackEntry(1, { title: "Grep is slow" }), feedbackEntry(2, { category: "friction", details: "the GREP tool" }), feedbackEntry(3, { suggestion: "grep faster" }), feedbackEntry(4)];
		expect(formatFeedbackList(es, "grep")).not.toContain("[id4]");
		expect(formatFeedbackList(es, "grep").match(/^\[/gm)).toHaveLength(3);
		expect(formatFeedbackList(es, "grep", "friction").match(/^\[/gm)).toHaveLength(1);
		expect(formatFeedbackList(es, "nothing")).toBe("No matching feedback filed yet.");
		expect(formatFeedbackList([])).toBe("No feedback filed yet.");
	});

	test("the tool never throws: a failing list becomes an error result", async () => {
		const bad = await feedbackListTool(() => { throw new Error("unreadable"); }).handler({ query: undefined, category: undefined }, {});
		expect(bad).toEqual({ content: [{ type: "text", text: "Could not list feedback: unreadable" }], isError: true });
		const ok = await feedbackListTool(async () => [feedbackEntry(1)]).handler({ query: "t1", category: undefined }, {});
		expect(ok.isError).toBeUndefined();
		expect((ok.content[0] as { text: string }).text).toContain("[id1]");
	});
});

test("remove drops only the entry with that id, notifies subscribers, and reports a missing id", () => {
	const store = new FeedbackStore(tmpFile());
	const a = store.add({ ...report, title: "A" });
	const b = store.add({ ...report, title: "B" });
	let calls = 0;
	store.subscribe(() => calls++);
	expect(store.remove(a.id)).toBe(true);
	expect(store.list()).toEqual([b]);
	expect(calls).toBe(1);
	expect(store.remove(a.id)).toBe(false);
	expect(calls).toBe(1);
});

test("setDismissed stamps and clears the field, keeps other lines, notifies subscribers, and reports a missing id", () => {
	const store = new FeedbackStore(tmpFile());
	const a = store.add({ ...report, title: "A" });
	const b = store.add({ ...report, title: "B" });
	appendFileSync(store.path, "{broken\n");
	let calls = 0;
	store.subscribe(() => calls++);
	expect(store.setDismissed(a.id, true)).toBe(true);
	const [first, second] = store.list();
	expect(Number.isNaN(Date.parse(first!.dismissed ?? ""))).toBe(false);
	expect(first).toMatchObject({ ...a, dismissed: first!.dismissed });
	expect(second).toEqual(b);
	expect(readFileSync(store.path, "utf8")).toContain("{broken\n");
	expect(calls).toBe(1);
	expect(store.setDismissed(a.id, false)).toBe(true);
	expect(store.list()).toEqual([a, b]);
	expect(calls).toBe(2);
	expect(store.setDismissed("nope", true)).toBe(false);
	expect(calls).toBe(2);
});

test("list keeps `dismissed` only when it is non-empty text", () => {
	const store = new FeedbackStore(tmpFile());
	const a = store.add(report);
	appendFileSync(store.path, `${JSON.stringify({ ...a, id: "b", dismissed: "" })}\n${JSON.stringify({ ...a, id: "c", dismissed: 5 })}\n`);
	expect(store.list().map((e) => e.dismissed)).toEqual([undefined, undefined, undefined]);
});

test("formatFeedbackList marks dismissed entries", () => {
	const e: FeedbackEntry = { ...feedbackEntry(1), dismissed: "2026-01-01T00:00:00.000Z" };
	expect(formatFeedbackList([e])).toContain("(dismissed by the user)");
	expect(formatFeedbackList([feedbackEntry(1)])).not.toContain("dismissed");
});
