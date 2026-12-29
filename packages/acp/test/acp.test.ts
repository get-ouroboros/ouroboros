import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AcpBackend, type AcpBackendOptions, type McpServer, acpSandbox, acpTimings, agentOf, batchSummary, isFallbackWorthy, isQuotaExhausted, resolveFallback, toolSummary } from "../src/backend.ts";
import { createBackend } from "@get-ouroboros/ouroboros-core";
import { mcpHosts } from "../src/sandbox.ts";
import { ACP_BACKENDS } from "../src/index.ts";
import { type AgentEvent, type Question, type QuestionAnswer, parseAgyEffort } from "@get-ouroboros/ouroboros-protocol/types";

process.env.OUROBOROS_ACP_CMD = `bun ${import.meta.dir}/mock-acp-agent.ts`;
// `opencode acp` is the same mock, told it is the other agent.
const opencodeBin = `${tmpdir()}/fake-opencode-${process.pid}.sh`;
writeFileSync(opencodeBin, `#!/bin/sh\nif [ "$1" = models ]; then printf 'prov/fake-small\\ngoogle-ai-plan/gemini-4-neon\\nopenrouter/anthropic/claude-opus-5.5\\n'; exit 0; fi\nMOCK_AGENT=opencode exec bun ${import.meta.dir}/mock-acp-agent.ts\n`, { mode: 0o755 });
process.env.OPENCODE_BIN = opencodeBin;
afterAll(() => rmSync(opencodeBin, { force: true }));

const backends: AcpBackend[] = [];
function make(opts: Partial<AcpBackendOptions> = {}): AcpBackend {
	const b = new AcpBackend({ role: "simplifier", cwd: import.meta.dir, model: "fake-large", readOnly: false, ...opts });
	backends.push(b);
	return b;
}

const defaultTimings = { ...acpTimings };
beforeEach(() => {
	Object.assign(acpTimings, { idleFinishMs: 300, watchdogMs: 50, killGraceMs: 200, inactivityMs: 60_000, toolInactivityMs: 60_000 });
});

afterEach(async () => {
	await Promise.all(backends.splice(0).map((b) => b.close()));
	Object.assign(acpTimings, defaultTimings);
});

test("streams events and returns the turn text", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	const res = await b.send("hello", (e) => events.push(e));
	expect(res.stopReason).toBe("end_turn");
	expect(res.text).toBe("echo: hello [model=fake-large thought=high mode=auto session=mock-1]");
	expect(events).toEqual([
		{ type: "thinking", text: "pondering" },
		{ type: "tool", id: "t1", name: "Read", summary: "Read notes.txt", status: "started" },
		{ type: "tool", id: "t1", name: "Read", summary: "Read notes.txt", status: "completed" },
		{ type: "text", text: "echo: hello" },
		{ type: "text", text: " [model=fake-large thought=high mode=auto session=mock-1]" },
	]);
});

test("readOnly applies plan mode; setModel switches model", async () => {
	const b = make({ readOnly: true });
	expect((await b.send("a", () => {})).text).toContain("model=fake-large thought=high mode=plan");
	await b.setModel("fake-small");
	expect(b.getModel()).toBe("fake-small");
	expect((await b.send("b", () => {})).text).toContain("model=fake-small thought=high mode=plan");
	await expect(b.setModel("nope")).rejects.toThrow(/unknown agy model "nope"/);
	expect(b.getModel()).toBe("fake-small");
});

test("reset starts a new session with the same config", async () => {
	const b = make({ readOnly: true });
	expect((await b.send("a", () => {})).text).toContain("session=mock-1");
	await b.reset();
	const text = (await b.send("b", () => {})).text;
	expect(text).toContain("session=mock-2");
	expect(text).toContain("model=fake-large thought=high mode=plan");
});

test("interrupt resolves the turn as cancelled", async () => {
	const b = make();
	const started = Promise.withResolvers<void>();
	const turn = b.send("SLOW", (e) => e.type === "text" && started.resolve());
	await started.promise;
	await b.interrupt();
	expect(await turn).toEqual({ text: "working", stopReason: "cancelled" });
});

/** Runs fn with the real agy CLI stubbed out (and optionally opencode replaced). */
async function withStubs<T>(fn: () => Promise<T>, opencode?: string): Promise<T> {
	const saved = process.env.OPENCODE_BIN;
	process.env.AGY_BIN = "/nonexistent/agy";
	if (opencode) process.env.OPENCODE_BIN = opencode;
	try {
		return await fn();
	} finally {
		delete process.env.AGY_BIN;
		process.env.OPENCODE_BIN = saved;
	}
}

test("listModels reports agy's models with their effort suffix, then every provider's from OpenCode's CLI", () =>
	withStubs(async () => {
		expect(await make().listModels()).toEqual([
			{ id: "fake-small", name: "Fake Small" },
			{ id: "fake-large", name: "Fake Large" },
			{ id: "gemini-4-neon-low", name: "Gemini 4 Neon (low)" },
			{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (medium)" },
			{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (high)" },
			...["low", "medium", "high", "xhigh"].map((e) => ({ id: `opencode:google-ai-plan/gemini-4-neon-${e}`, name: `Gemini 4 Neon via OpenCode (${e})` })),
			{ id: "opencode:prov/fake-small", name: "Fake Small via OpenCode (prov)" },
			{ id: "opencode:openrouter/anthropic/claude-opus-5.5", name: "Anthropic / Claude Opus 5.5 via OpenCode (openrouter)" },
		]);
	}));

test("listModels without opencode lists agy's models only", () =>
	withStubs(async () => {
		const ids = (await make().listModels()).map((m) => m.id);
		expect(ids).toEqual(["fake-small", "fake-large", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high"]);
	}, "/nonexistent/opencode"));

test("a bare opencode model id can be selected and used for a turn", () =>
	withStubs(async () => {
		const b = make();
		await b.setModel("opencode:prov/fake-large");
		expect(b.getModel()).toBe("opencode:prov/fake-large");
		expect((await b.send("hi", () => {})).text).toContain("model=prov/fake-large");
	}));

test("an OpenCode call shows its content as output, not rawOutput's metadata", () =>
	withStubs(async () => {
		const b = make({ model: "opencode:prov/fake-large" });
		const events: AgentEvent[] = [];
		await b.send("OCTOOLS", (e) => events.push(e));
		const last = (id: string) => events.filter((e) => e.type === "tool" && e.id === id).at(-1) as Extract<AgentEvent, { type: "tool" }> | undefined;
		expect(last("o1")).toMatchObject({ status: "completed", output: "On branch main" });
		expect(last("o2")).toMatchObject({ status: "failed", output: "File not found: /x/missing.ts" });
		expect(last("o3")).toMatchObject({ status: "completed" });
		expect(last("o3")?.output).toBeUndefined();
		expect(last("o4")).toMatchObject({ status: "completed", output: "Image read" });
		expect(events.find((e) => e.type === "image")).toMatchObject({ mimeType: "image/png", parentId: "o4" });
		expect(last("o5")).toMatchObject({ summary: "cat summary.json" });
		expect(last("o5")?.output).toContain("toolSummary");
	}));

test("a model id without an effort suffix has no effort", async () => {
	const b = make();
	expect(b.getEffort()).toBeUndefined();
	await expect(b.setEffort("high")).rejects.toThrow(/model id/);
	expect(b.kind).toBe("agy");
});

test("parseAgyEffort reads the effort suffix of a model id", () => {
	expect(parseAgyEffort("gemini-4-neon-high")).toEqual({ base: "gemini-4-neon", effort: "high" });
	expect(parseAgyEffort("gemini-4-neon-xhigh")).toEqual({ base: "gemini-4-neon", effort: "xhigh" });
	expect(parseAgyEffort("gemini-4-neon")).toBeUndefined();
	expect(parseAgyEffort("low")).toBeUndefined();
});

test("setEffort switches to the model id with the new suffix", async () => {
	const b = make({ model: "gemini-4-neon-medium" });
	expect(b.getEffort()).toBe("medium");
	await b.setEffort("high");
	expect(b.getModel()).toBe("gemini-4-neon-high");
	expect(b.getEffort()).toBe("high");
});

test("a failed prompt rejects with the server's message", async () => {
	await expect(make().send("FAIL", () => {})).rejects.toThrow("agy: agy failed: boom");
});

test("a dying server rejects the pending turn, and the next send respawns it", async () => {
	const b = make();
	await expect(b.send("DIE", () => {})).rejects.toThrow(/exited with code 3/);
	expect((await b.send("again", () => {})).text).toContain("echo: again");
});

test("toolSummary shows the path for read tool calls", () => {
	expect(toolSummary({ toolCallId: "1", kind: "read", title: "Read file", locations: [{ path: "/a/b.ts" }] })).toBe("/a/b.ts");
	expect(toolSummary({ toolCallId: "1", kind: "read", title: "Read file", rawInput: { file_path: "/x.ts" } })).toBe("/x.ts");
	expect(toolSummary({ toolCallId: "1", kind: "execute", title: "Run ls", locations: [{ path: "/a" }] })).toBe("Run ls");
});

test("toolSummary shows read and edited files relative to cwd when inside it", () => {
	expect(toolSummary({ toolCallId: "1", kind: "read", title: "Read file", locations: [{ path: "/ws/src/b.ts" }] }, "/ws")).toBe("src/b.ts");
	expect(toolSummary({ toolCallId: "1", kind: "edit", title: "edit", locations: [{ path: "/ws/src/b.ts" }] }, "/ws/")).toBe("src/b.ts");
	expect(toolSummary({ toolCallId: "1", kind: "read", title: "Read file", locations: [{ path: "/wsx/b.ts" }] }, "/ws")).toBe("/wsx/b.ts");
	expect(toolSummary({ toolCallId: "1", kind: "delete", title: "delete", locations: [{ path: "/ws/b.ts" }] }, "/ws")).toBe("/ws/b.ts");
});

test("a path that arrives in an update without the kind is still shown relative to cwd", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send(`LATEPATH ${import.meta.dir}/src/a.ts`, (e) => events.push(e));
	const summaries = events.filter((e) => e.type === "tool" && e.id === "e1").map((e) => (e as { summary: string }).summary);
	expect(summaries.at(-1)).toBe("src/a.ts");
});

test("agy: a backgrounded command becomes a detached task and manage_task rows name the task, though updates omit the input", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send("BGTASK", (e) => events.push(e));
	const task = events.find((e) => e.type === "task");
	expect(task).toMatchObject({ id: "x1", status: "running", command: "pnpm test", description: "Run tests", detached: true });
	const x1 = events.filter((e) => e.type === "tool" && e.id === "x1").at(-1);
	expect(x1).toMatchObject({ status: "completed", output: "Continues in the background as a task." });
	const m1 = events.filter((e) => e.type === "tool" && e.id === "m1") as { name: string; summary: string }[];
	expect(m1.length).toBeGreaterThan(1);
	for (const e of m1) expect(e).toMatchObject({ name: "manage_task", summary: "Check task-3" });
	await b.close();
	expect(events.filter((e) => e.type === "task").at(-1)).toMatchObject({ id: "x1", status: "stopped" });
});

test("agy: a manage_task result written to a step file reaches the row, at once or a moment after the call completes", async () => {
	const home = `${import.meta.dir}/.home-${process.pid}`;
	const prev = process.env.HOME;
	process.env.HOME = home;
	try {
		const b = make();
		const events: AgentEvent[] = [];
		await b.send("MANAGELATE", (e) => events.push(e));
		const last = (id: string) => events.filter((e) => e.type === "tool" && e.id === id).at(-1);
		expect(last("m1")).toMatchObject({ status: "completed", output: expect.stringContaining("Last progress: 0s ago") });
		expect(last("m2")).toMatchObject({ status: "completed", output: 'Task "mk/task-2" cancelled.' });
		await b.close();
	} finally {
		process.env.HOME = prev;
		await Bun.$`rm -rf ${home}`;
	}
});

test("agy: a manage_task result written after the turn ended still reaches the turn's onEvent", async () => {
	const home = `${import.meta.dir}/.home-${process.pid}`;
	const prev = process.env.HOME;
	process.env.HOME = home;
	try {
		const b = make();
		const events: AgentEvent[] = [];
		await b.send("MANAGEEND", (e) => events.push(e));
		const last = () => events.filter((e) => e.type === "tool" && e.id === "e1").at(-1);
		expect(last()).toMatchObject({ summary: "List background tasks" });
		expect((last() as { output?: string }).output).toBeUndefined();
		await new Promise((r) => setTimeout(r, 900));
		expect(last()).toMatchObject({ name: "manage_task", status: "completed", output: "No background tasks are currently running." });
		await b.close();
	} finally {
		process.env.HOME = prev;
		await Bun.$`rm -rf ${home}`;
	}
});

test("agy: a schedule call is summarised from its input, before and after it completes", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send("SCHEDULE", (e) => events.push(e));
	const rows = events.filter((e) => e.type === "tool" && e.id === "s1") as { name: string; summary: string; status: string }[];
	expect(rows[0]).toMatchObject({ name: "schedule", summary: "In 8 s: timer check", status: "started" });
	expect(rows.at(-1)).toMatchObject({ name: "schedule", summary: "In 8 s: timer check", status: "completed" });
	await b.close();
});

test("agy: a schedule call whose input arrives on a later update is summarised then", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send("SCHEDLATE", (e) => events.push(e));
	const rows = events.filter((e) => e.type === "tool" && e.id === "s2") as { summary: string; status: string; input?: unknown }[];
	expect(rows[0]!.summary).toBe("Run schedule");
	expect(rows[1]).toMatchObject({ status: "started", summary: "In 8 s: timer check", input: { DurationSeconds: 8 } });
	expect(rows.at(-1)).toMatchObject({ status: "completed", summary: "In 8 s: timer check" });
	await b.close();
});

test("agy: a schedule call whose input arrives only with its failure sends that input", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send("SCHEDBAD", (e) => events.push(e));
	const rows = events.filter((e) => e.type === "tool" && e.id === "s3");
	expect(rows.at(-1)).toMatchObject({ status: "failed", summary: "In 10 s: hi", input: { DurationSeconds: 10, IsDaemon: true } });
	await b.close();
});

test("OpenCode: a command whose output is a fenced block is not taken for an agy background task", async () => {
	const b = make({ model: "opencode:prov/fake-large" });
	const events: AgentEvent[] = [];
	await b.send("BGTASK", (e) => events.push(e));
	expect(events.some((e) => e.type === "task")).toBe(false);
	expect(events.filter((e) => e.type === "tool" && e.id === "x1").at(-1)).toMatchObject({ output: "```\npnpm test\n```" });
});

test("resumeSessionId: loads the session when the agent supports session/load", async () => {
	process.env.MOCK_ACP_LOAD = "1";
	try {
		const ids: (string | undefined)[] = [];
		const b = make({ resumeSessionId: "saved-7", onSessionId: (id) => ids.push(id) });
		const res = await b.send("hi", () => {});
		expect(res.text).toBe("echo: hi [model=fake-large thought=high mode=auto session=saved-7]");
		expect(ids).toEqual(["saved-7"]);
		await b.reset();
		expect((await b.send("again", () => {})).text).toContain("session=mock-1");
		expect(ids).toEqual(["saved-7", undefined, "mock-1"]);
	} finally {
		delete process.env.MOCK_ACP_LOAD;
	}
});

test("resumeSessionId: falls back to a new session with a notice", async () => {
	const notices: string[] = [];
	const b = make({ resumeSessionId: "saved-7", onNotice: (t) => notices.push(t) });
	expect((await b.send("hi", () => {})).text).toContain("session=mock-1");
	expect(notices).toEqual(["agy cannot resume sessions; the simplifier starts a new conversation."]);

	process.env.MOCK_ACP_LOAD = "1";
	try {
		const notices2: string[] = [];
		const c = make({ resumeSessionId: "gone", onNotice: (t) => notices2.push(t) });
		expect((await c.send("hi", () => {})).text).toContain("session=mock-1");
		expect(notices2[0]).toMatch(/Could not resume the simplifier's agy session/);
	} finally {
		delete process.env.MOCK_ACP_LOAD;
	}
});

const PNG = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };

test("images go to the agent as image blocks when it advertises promptCapabilities.image", async () => {
	process.env.MOCK_ACP_IMAGE = "1";
	try {
		const b = make();
		expect(await b.supportsImages()).toBe(true);
		const events: AgentEvent[] = [];
		await b.send("look", (e) => events.push(e), [PNG]);
		expect(events[0]).toEqual({ type: "image", ...PNG });
	} finally {
		delete process.env.MOCK_ACP_IMAGE;
	}
});

test("images are refused with a clear error when the agent cannot take them", async () => {
	const b = make();
	expect(await b.supportsImages()).toBe(false);
	await expect(b.send("look", () => {}, [PNG])).rejects.toThrow(/does not accept images/);
});

test("runs of tool calls get a tool-summary when text resumes and at the end of the turn", async () => {
	const b = make();
	const events: AgentEvent[] = [];
	await b.send("TOOLS", (e) => events.push(e));
	const summaries = events.filter((e) => e.type === "tool-summary");
	expect(summaries).toEqual([
		{ type: "tool-summary", summary: "Read 2 files, ran 1 command", toolIds: ["a", "b", "c"] },
		{ type: "tool-summary", summary: "Ran 1 command, edited 1 file", toolIds: ["d", "e"] },
	]);
	// The first summary comes before the text that follows the calls.
	expect(events.findIndex((e) => e.type === "tool-summary")).toBeLessThan(events.findIndex((e) => e.type === "text"));
});

test("batchSummary skips lone calls and counts unknown kinds as other", () => {
	expect(batchSummary(["read"])).toBeUndefined();
	expect(batchSummary(["other", undefined, "fetch"])).toBe("Made 2 other calls, fetched 1 URL");
});

test("agy tool JSON: toolSummary is extracted and the rest rendered readably", async () => {
	const { agyToolJson, agyToolOutput } = await import("@get-ouroboros/ouroboros-core");
	const json = JSON.stringify({ toolSummary: "List src files", output: "a.ts\nb.ts", exitCode: 0 });
	const o = agyToolJson([{ type: "content", content: { type: "text", text: json } }]);
	expect(o?.toolSummary).toBe("List src files");
	expect(agyToolOutput(o!)).toBe("output:\na.ts\nb.ts\nexitCode: 0");
	expect(agyToolOutput({ toolSummary: "x", output: "hi" })).toBe("hi");
	expect(agyToolJson("ls -la")).toBeUndefined();
	expect(agyToolJson("{not json")).toBeUndefined();
	expect(agyToolJson({ foo: 1 })).toBeUndefined();
});

test("a turn whose reply ends at agy's model-call error ends as an error", async () => {
	const b = make({ readOnly: true });
	const res = await b.send("APIERROR", () => {});
	expect(res).toEqual({ text: "Reading the diff.\n\n\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n", stopReason: "error", error: "agy: NOT_FOUND (code 404): Requested entity was not found." });
	// The conversation is still usable, and a reply that goes on past such a line did not fail.
	const next = await b.send("hello\n⚠ NOT_FOUND (code 404): x", () => {});
	expect(next.text).toContain("\n⚠ NOT_FOUND (code 404): x\n");
	expect(next.stopReason).toBe("end_turn");
});

test("a plan document neither replaces a failed reply nor hides its error", async () => {
	const dir = mkdtempSync(join(tmpdir(), "acp-plan-"));
	const plan = join(dir, "antigravity-cli", "brain", "c1", "plan.md");
	mkdirSync(dirname(plan), { recursive: true });
	writeFileSync(plan, `# Review\n\n${"A long review that agy put in its plan document. ".repeat(5)}\nThe end.`);
	try {
		const b = make({ readOnly: true });
		// Without a failure the document is shown in the chat.
		const ok = await b.send(`PLAN ${plan}`, () => {});
		expect(ok).toMatchObject({ stopReason: "end_turn", text: expect.stringContaining("The end.") });
		const res = await b.send(`APIERROR PLAN ${plan}`, () => {});
		expect(res.stopReason).toBe("error");
		expect(res.text).not.toContain("The end.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "notice" ? [e.text] : []));

test("a read-only turn that replied then went quiet ends on its own; a stuck agy is restarted", async () => {
	const b = make({ readOnly: true });
	const events: AgentEvent[] = [];
	expect(await b.send("HANG", (e) => events.push(e))).toEqual({ text: "review", stopReason: "end_turn" });
	expect(notices(events)).toEqual([expect.stringContaining("went quiet")]);
	const next: AgentEvent[] = [];
	const res = await b.send("hello", (e) => next.push(e));
	expect(res.text).toContain("echo: hello");
	// A restarted mock server numbers sessions from 1 again; the notice shows the restart.
	// It waited for the stuck turn, then learned agy was restarted.
	expect(notices(next)).toEqual([expect.stringContaining("agy was restarted")]);
});

test("a writing turn is not ended for going quiet", async () => {
	const b = make();
	const turn = b.send("HANG", () => {});
	const r = await Promise.race([turn, Bun.sleep(600).then(() => "pending")]);
	expect(r).toBe("pending");
	await b.interrupt();
	expect((await turn).stopReason).toBe("cancelled");
});

test("interrupting a turn stuck on a child kills the child and keeps the conversation", async () => {
	const b = make();
	const started = Promise.withResolvers<void>();
	const turn = b.send("HANGCHILD", (e) => e.type === "text" && started.resolve());
	await started.promise;
	await b.interrupt();
	expect((await turn).stopReason).toBe("cancelled");
	const t0 = Date.now();
	const res = await b.send("hello", () => {});
	expect(Date.now() - t0).toBeLessThan(2000);
	expect(res.text).toContain("session=mock-1");
});

test("agy backend from createBackend is an AcpBackend that answers sync getters without connecting", async () => {
	const b = createBackend("agy", { role: "simplifier", cwd: import.meta.dir, model: "gemini-4-neon-medium", readOnly: true }, ACP_BACKENDS);
	expect(b).toBeInstanceOf(AcpBackend);
	expect(b.kind).toBe("agy");
	expect(b.getModel()).toBe("gemini-4-neon-medium");
	expect(b.getEffort()).toBe("medium");
	expect("steer" in b).toBe(true);
	await b.close();
});

test("interrupt before the session is up cancels the turn, and the session stays usable", async () => {
	const b = make();
	const turn = b.send("SLOW", () => {});
	await b.interrupt(); // still connecting
	expect(await turn).toMatchObject({ stopReason: "cancelled" });

	const slow = b.send("SLOW", () => {});
	await Bun.sleep(300);
	await b.interrupt();
	expect(await slow).toMatchObject({ stopReason: "cancelled" });
	const after = await b.send("again", () => {});
	expect(after.text).toContain("echo: again");
});

test("interrupt returns at once, without waiting for the agent to acknowledge", async () => {
	const b = make();
	await b.send("warm up", () => {});
	const slow = b.send("SLOW", () => {});
	await Bun.sleep(300);
	const t0 = Date.now();
	void b.interrupt();
	expect(await slow).toMatchObject({ stopReason: "cancelled" });
	expect(Date.now() - t0).toBeLessThan(100);
	const after = await b.send("again", () => {});
	expect(after.text).toContain("echo: again");
	expect(after.text).toContain("session=mock-1");
});

test("a model id with an effort sets the base model and the thought level", async () => {
	const b = make({ model: "gemini-4-neon-medium" });
	expect((await b.send("a", () => {})).text).toContain("model=gemini-4-neon thought=medium");
	await b.setEffort("low");
	expect((await b.send("b", () => {})).text).toContain("model=gemini-4-neon thought=low");
	await b.setModel("fake-large");
	expect((await b.send("c", () => {})).text).toContain("model=fake-large");
	await expect(b.setModel("gemini-9-low")).rejects.toThrow(/unknown agy model "gemini-9-low" \(available: fake-small, fake-large, gemini-4-neon-low/);
});

test("a builder runs in auto mode, a read-only agent in plan mode", async () => {
	expect((await make().send("a", () => {})).text).toContain("mode=auto");
	expect((await make({ readOnly: true }).send("a", () => {})).text).toContain("mode=plan");
});

const outcome = async (b: AcpBackend, prompt: string) => JSON.parse((await b.send(prompt, () => {})).text.replace(/^[a-z]+: /, "")) as { outcome: string; optionId?: string };
const ALLOW = { outcome: "selected", optionId: "allow" };
const REJECT = { outcome: "selected", optionId: "reject" };

test("yolo allows every permission request", async () => {
	expect(await outcome(make({ yolo: true }), "PERM execute rm x")).toEqual(ALLOW);
});

test("agy: a manage_task permission request names the action and the task", async () => {
	const asked: { tool: string; summary: string }[] = [];
	const b = make({ askPermission: async (r) => (asked.push(r), true) });
	expect(await outcome(b, "PERM manage_task kill c/task-3")).toEqual(ALLOW);
	expect(asked[0]).toMatchObject({ tool: "manage_task", summary: "Stop task-3" });
});

test("setYolo turns permission requests on and off for later requests", async () => {
	const asked: unknown[] = [];
	const b = make({ askPermission: async (r) => (asked.push(r), false) });
	expect(await outcome(b, "PERM execute rm x")).toEqual(REJECT);
	b.setYolo(true);
	expect(await outcome(b, "PERM execute rm x")).toEqual(ALLOW);
	b.setYolo(false);
	expect(await outcome(b, "PERM execute rm x")).toEqual(REJECT);
	expect(asked).toHaveLength(2);
	// Read-only still wins over a turned-on yolo.
	const ro = make({ readOnly: true });
	ro.setYolo(true);
	expect((await ro.send("PERM execute rm x", () => {})).text).toStartWith(`perm: ${JSON.stringify(REJECT)}`);
});

test("a read-only agent may read and run read-only commands, nothing else", async () => {
	const asked: unknown[] = [];
	const b = make({ readOnly: true, askPermission: async (r) => (asked.push(r), true) });
	expect(await outcome(b, "PERM execute git status --short")).toEqual(ALLOW);
	expect(await outcome(b, "PERM read /x/a.txt")).toEqual(ALLOW);
	// agy ends its turn on a refusal; the turn goes on with a prompt that explains it.
	const refused = async (prompt: string, what: string) => {
		const text = (await b.send(prompt, () => {})).text;
		expect(text.startsWith(`perm: ${JSON.stringify(REJECT)}`)).toBe(true);
		expect(text).toContain(`echo: Ouroboros refused \`${what}\`: as a read-only reviewer`);
	};
	await refused("PERM execute rm x", "rm x");
	await refused("PERM edit /x/a.txt", "Edit /x/a.txt");
	await refused("PERM switch_mode auto", "Switch_mode auto");
	await refused("PERM other x", "x x");
	expect(asked).toEqual([]);
});

/** Runs fn with the real agy command (no OUROBOROS_ACP_CMD) and `sandbox` in place of the OS sandbox. */
async function withSandbox(sandbox: Partial<typeof acpSandbox>, fn: () => Promise<void>) {
	const saved = { ...acpSandbox };
	const cmd = process.env.OUROBOROS_ACP_CMD;
	delete process.env.OUROBOROS_ACP_CMD;
	Object.assign(acpSandbox, { available: () => true }, sandbox);
	try {
		await fn();
	} finally {
		Object.assign(acpSandbox, saved);
		process.env.OUROBOROS_ACP_CMD = cmd;
	}
}

/** A sandbox that "wraps" opencode as the mock in its OpenCode role (models google-ai-plan/gemini-4-neon, prov/fake-*). */
const openCodeSandbox = async () => ({ argv: ["bun", `${import.meta.dir}/mock-acp-agent.ts`], env: { ...process.env, MOCK_AGENT: "opencode" }, github: false, cleanup: () => {} });

/** A sandbox that "wraps" agy as the mock agent, counting cleanups. */
function mockSandbox(github = false) {
	const state = { cleanups: 0, wrapped: [] as string[][], opts: [] as { hosts?: string[] }[] };
	const wrap = async (cmd: string[], _cwd?: string, _agent?: string, opts?: { hosts?: string[] }) => {
		state.wrapped.push(cmd);
		if (opts) state.opts.push(opts);
		return { argv: ["bun", `${import.meta.dir}/mock-acp-agent.ts`], env: process.env, github, cleanup: () => void state.cleanups++ };
	};
	return { state, wrap };
}

test("a sandboxed read-only agent refuses OpenCode models outside the Google AI plan, which its sandbox can't reach", async () => {
	const { state, wrap } = mockSandbox();
	await withSandbox({ wrap }, async () => {
		const b = make({ readOnly: true, model: "opencode:openrouter/qwen/qwen3-max" });
		expect(await b.send("hi", () => {}).catch((e: Error) => e.message)).toMatch(/can't run for the read-only simplifier: its sandbox reaches only Google's APIs/);
		expect(state.wrapped).toEqual([]);
		// A non-plan id ending in an effort word is a model of its own, not an effort variant.
		expect(b.getEffort()).toBeUndefined();
	});
});

test("a running sandboxed OpenCode refuses a switch to a non-Google model, and accepts a Google one", async () => {
	await withSandbox({ wrap: openCodeSandbox }, async () => {
		const b = make({ readOnly: true, model: "opencode:google-ai-plan/gemini-4-neon" });
		expect((await b.send("hi", () => {})).stopReason).toBe("end_turn");
		expect(await b.setModel("opencode:prov/fake-small").catch((e: Error) => e.message)).toMatch(/can't run for the read-only simplifier/);
		expect(b.getModel()).toBe("opencode:google-ai-plan/gemini-4-neon");
	});
});

test("a sandboxed read-only agent may run any command, but still not edit; the sandbox is released on exit", async () => {
	const { state, wrap } = mockSandbox();
	await withSandbox({ wrap }, async () => {
		const b = make({ readOnly: true });
		expect(await outcome(b, "PERM execute rm x")).toEqual(ALLOW);
		expect(state.wrapped[0]?.at(-1)).toBe("acp");
		const text = (await b.send("PERM edit /x/a.txt", () => {})).text;
		expect(text).toStartWith(`perm: ${JSON.stringify(REJECT)}`);
		expect(text).toContain("echo: Ouroboros refused `Edit /x/a.txt`: as a read-only reviewer you may read and search files and run any command");
		expect(text).toContain("cannot write the project or reach the network");
		await b.close();
		await Bun.sleep(50);
		expect(state.cleanups).toBe(1);
	});
});

test("a sandbox that can read GitHub says so, and that nothing can be written there", async () => {
	const { wrap } = mockSandbox(true);
	await withSandbox({ wrap }, async () => {
		const b = make({ readOnly: true });
		const text = (await b.send("PERM edit /x/a.txt", () => {})).text;
		expect(text).toContain("it can read from GitHub");
		expect(text).toContain("nothing can be written there");
		expect(text).not.toContain("reach the network");
		await b.close();
	});
});

test("a builder is never sandboxed", async () => {
	const { state, wrap } = mockSandbox();
	await withSandbox({ wrap }, async () => {
		// Without the mock command the builder would start the real agy; stop before it does.
		const b = make({ readOnly: false });
		process.env.AGY_BIN = "/nonexistent/agy";
		try {
			await expect(b.send("a", () => {})).rejects.toThrow();
		} finally {
			delete process.env.AGY_BIN;
		}
		expect(state.wrapped).toEqual([]);
	});
});

test("a read-only agent whose sandbox can't be set up fails instead of running unsandboxed", async () => {
	await withSandbox({ wrap: async () => Promise.reject(new Error("no bwrap")) }, async () => {
		await expect(make({ readOnly: true }).send("a", () => {})).rejects.toThrow("Could not set up the sandbox for the read-only agy agent (no bwrap)");
	});
});

test("close() while the sandbox is being set up starts no agy and releases the sandbox", async () => {
	const { state, wrap } = mockSandbox();
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	await withSandbox({ wrap: async (cmd) => (await gate, wrap(cmd)) }, async () => {
		const b = make({ readOnly: true });
		const sent = b.send("a", () => {});
		await Bun.sleep(20);
		await b.close();
		release();
		await expect(sent).rejects.toThrow("closed while it started");
		expect(state.cleanups).toBe(1);
		expect((b as unknown as { proc?: unknown }).proc).toBeUndefined();
	});
});

test("a read-only agent refuses writes even with yolo, and the reply to the refusal is its own paragraph", async () => {
	const b = make({ readOnly: true, yolo: true });
	expect(await outcome(b, "PERM execute git status")).toEqual(ALLOW);
	const text = (await b.send("PERM execute rm x", () => {})).text;
	expect(text).toStartWith(`perm: ${JSON.stringify(REJECT)}\n\necho: Ouroboros refused \`rm x\``);
});

test("a builder's permission requests go to askPermission", async () => {
	const asked: unknown[] = [];
	let answer = true;
	const b = make({ askPermission: async (r) => (asked.push(r), answer) });
	expect(await outcome(b, "PERM execute rm x")).toEqual(ALLOW);
	answer = false;
	expect(await outcome(b, "PERM execute rm x")).toEqual(REJECT);
	expect(asked[0]).toEqual({ tool: "Execute", summary: "rm x", detail: "rm x" });
	expect(await outcome(make(), "PERM execute rm x")).toEqual(REJECT);
});

test("an interaction_ permission request is a question; the picked option is the answer", async () => {
	const asked: Question[][] = [];
	let answer: QuestionAnswer[] | undefined = [{ selected: ["blue"] }];
	const b = make({ askQuestion: async (qs) => (asked.push(qs), answer) });
	expect(await outcome(b, "INTERACT")).toEqual({ outcome: "selected", optionId: "o2" });
	expect(asked[0]).toEqual([{ question: "Which color?", header: "Question", multiSelect: false, options: [{ label: "red", description: "" }, { label: "blue", description: "" }] }]);
	answer = [{ selected: ["green"] }];
	expect(await outcome(b, "INTERACT")).toEqual({ outcome: "cancelled" });
	answer = undefined;
	expect(await outcome(b, "INTERACT")).toEqual({ outcome: "cancelled" });
	expect(await outcome(make(), "INTERACT")).toEqual({ outcome: "cancelled" });
});

const elicit = async (answer: QuestionAnswer[] | undefined) => {
	const b = make({ askQuestion: async () => answer });
	return JSON.parse((await b.send("ELICIT", () => {})).text.replace(/^elicit: /, ""));
};

test("elicitation questions reach askQuestion in numeric order and the answers map back", async () => {
	const asked: Question[][] = [];
	const b = make({ askQuestion: async (qs) => (asked.push(qs), [{ selected: ["blue"] }, { selected: ["apple", "banana"] }, { selected: ["no"] }]) });
	const res = JSON.parse((await b.send("ELICIT", () => {})).text.replace(/^elicit: /, ""));
	expect(asked[0]!.map((q) => [q.question, q.header, q.multiSelect, q.options.map((o) => o.label)])).toEqual([
		["Favourite colour?", "Question 1", false, ["red", "green", "blue", "Other"]],
		["Fruits?", "Question 2", true, ["apple", "banana", "Other"]],
		["Tenth?", "Question 10", false, ["yes", "no"]],
	]);
	expect(res).toEqual({ action: "accept", content: { q1: "3", q2: ["1", "2"], q10: "2" } });
});

test("an elicitation Other answer goes to the _other field; Other without text is omitted", async () => {
	expect((await elicit([{ selected: ["Other"], other: "teal" }, { selected: ["banana", "Other"], other: "kiwi" }, { selected: ["yes"] }])).content).toEqual({ q1_other: "teal", q2: ["2"], q2_other: "kiwi", q10: "1" });
	expect((await elicit([{ selected: ["Other"] }, { selected: [] }, { selected: ["yes"] }])).content).toEqual({ q10: "1" });
});

test("a dismissed elicitation is cancelled, and one with no askQuestion is declined", async () => {
	expect(await elicit(undefined)).toEqual({ action: "cancel" });
	expect(JSON.parse((await make().send("ELICIT", () => {})).text.replace(/^elicit: /, ""))).toEqual({ action: "decline" });
});

test("interrupt while an elicitation waits for the user cancels the turn at once", async () => {
	const b = make({ askQuestion: () => new Promise(() => {}) });
	const p = b.send("ELICIT", () => {});
	await Bun.sleep(300);
	const t0 = Date.now();
	await b.interrupt();
	expect((await p).stopReason).toBe("cancelled");
	expect(Date.now() - t0).toBeLessThan(100);
});

test("the inactivity watchdog stands down while agy waits for the user", async () => {
	acpTimings.inactivityMs = 200;
	const b = make({ askQuestion: async () => (await Bun.sleep(600), [{ selected: ["red"] }, { selected: [] }, { selected: ["yes"] }]) });
	const res = await b.send("ELICIT", () => {});
	expect(res.stopReason).toBe("end_turn");
	expect(res.text).toContain('"action":"accept"');
});

test("a read-only turn waiting on the user is not idle-finished", async () => {
	const b = make({ readOnly: true, askQuestion: async () => (await Bun.sleep(600), [{ selected: ["red"] }, { selected: [] }, { selected: ["yes"] }]) });
	const events: AgentEvent[] = [];
	const res = await b.send("SAY ELICIT", (e) => events.push(e));
	expect(notices(events)).toEqual([]);
	expect(res.text).toContain('"action":"accept"');
});

test("an effort the model does not offer is refused and the model stays as it was", async () => {
	const b = make({ model: "gemini-4-neon-medium" });
	await b.send("a", () => {});
	await expect(b.setModel("gemini-4-neon-max")).rejects.toThrow();
	expect((await b.send("b", () => {})).text).toContain("model=gemini-4-neon thought=medium");
});

test("the inactivity watchdog ends a silent turn, restarts agy and the next send resumes the session", async () => {
	process.env.MOCK_ACP_RESUME = "1";
	try {
		acpTimings.inactivityMs = 300;
		const b = make();
		await b.send("a", () => {});
		await b.reset();
		expect((await b.send("b", () => {})).text).toContain("session=mock-2");
		const events: AgentEvent[] = [];
		await expect(b.send("SILENT", (e) => events.push(e))).rejects.toThrow(/stopped responding/);
		expect(notices(events)).toEqual([expect.stringContaining("agy sent nothing for")]);
		// A fresh agy numbers sessions from 1 again, so mock-2 shows the session was resumed.
		const res = await b.send("again", () => {});
		expect(res.text).toContain("echo: again");
		expect(res.text).toContain("session=mock-2");
	} finally {
		delete process.env.MOCK_ACP_RESUME;
	}
});

test("a turn that went silent after replying ends with the text so far", async () => {
	acpTimings.inactivityMs = 300;
	const b = make();
	expect(await b.send("HANG", () => {})).toEqual({ text: "review", stopReason: "end_turn" });
	expect((await b.send("again", () => {})).text).toContain("echo: again");
});

test("a restart after a stuck turn resumes the session", async () => {
	process.env.MOCK_ACP_RESUME = "1";
	try {
		const b = make({ readOnly: true });
		await b.send("a", () => {});
		await b.reset();
		await b.send("b", () => {});
		expect((await b.send("HANG", () => {})).stopReason).toBe("end_turn");
		const next: AgentEvent[] = [];
		const res = await b.send("hello", (e) => next.push(e));
		expect(notices(next)).toEqual([expect.stringContaining("conversation was resumed")]);
		expect(res.text).toContain("session=mock-2");
	} finally {
		delete process.env.MOCK_ACP_RESUME;
	}
});

test("a session saved by the old shim resumes its agy conversation", async () => {
	const home = `${import.meta.dir}/.home-${process.pid}`;
	await Bun.write(`${home}/.agy-acp/sessions.json`, JSON.stringify({ sessions: { "shim-1": { conversationId: "saved-9" } } }));
	const prev = process.env.HOME;
	process.env.HOME = home;
	process.env.MOCK_ACP_RESUME = "1";
	try {
		const ids: (string | undefined)[] = [];
		const b = make({ resumeSessionId: "shim-1", onSessionId: (id) => ids.push(id) });
		expect((await b.send("hi", () => {})).text).toContain("session=saved-9");
		expect(ids).toEqual(["saved-9"]);
	} finally {
		process.env.HOME = prev;
		delete process.env.MOCK_ACP_RESUME;
		await Bun.$`rm -rf ${home}`;
	}
});

// --- fallback chain -----------------------------------------------------------


test("agentOf and resolveFallback: opencode ids, provider-only entries resolve against the replaced model", () => {
	expect(agentOf("opencode:google-ai-plan/gemini-4-neon-high")).toBe("opencode");
	expect(agentOf("gemini-4-neon-high")).toBe("agy");
	expect(resolveFallback("opencode:google-ai-plan", "gemini-4-neon-high")).toBe("opencode:google-ai-plan/gemini-4-neon-high");
	expect(resolveFallback("opencode:other", "opencode:google-ai-plan/gemini-4-neon-low")).toBe("opencode:other/gemini-4-neon-low");
	expect(resolveFallback("opencode:google-ai-plan/gemini-4-carbon", "gemini-4-neon-high")).toBe("opencode:google-ai-plan/gemini-4-carbon");
	expect(resolveFallback("claude-opus-5-5-high", "gemini-4-neon-high")).toBe("claude-opus-5-5-high");
});

test("isFallbackWorthy: quota and unavailable models, not other failures", () => {
	expect(isFallbackWorthy("⚠ RESOURCE_EXHAUSTED (code 429): quota")).toBe(true);
	expect(isFallbackWorthy("⚠ NOT_FOUND (code 404): Requested entity was not found.")).toBe(true);
	expect(isFallbackWorthy("agy: model x is not available")).toBe(true);
	expect(isFallbackWorthy("agy: ACP server exited with code 3")).toBe(false);
});

test("a quota error line before any output hops to the opencode model and reruns the prompt", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
	const events: AgentEvent[] = [];
	const res = await b.send("QUOTA please", (e) => events.push(e));
	expect(res.stopReason).toBe("end_turn");
	expect(res.text).toContain("echo: QUOTA please [model=prov/fake-small thought=high mode=build session=mock-1]");
	expect(res.text).not.toContain("RESOURCE_EXHAUSTED");
	expect(b.getModel()).toBe("opencode:prov/fake-small");
	expect(notices(events)).toEqual([expect.stringMatching(/agy: fake-large is out of quota .*RESOURCE_EXHAUSTED.*falling back to opencode:prov\/fake-small \(new conversation/)]);
	// Sticky: the next turn stays on OpenCode, with no more notices.
	const next: AgentEvent[] = [];
	expect((await b.send("QUOTA again", (e) => next.push(e))).text).toContain("model=prov/fake-small");
	expect(notices(next)).toEqual([]);
});

test("a thrown quota error hops too, and a provider-only entry keeps the model", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov"] });
	const events: AgentEvent[] = [];
	const res = await b.send("QUOTATHROW", (e) => events.push(e));
	expect(res.text).toContain("model=prov/fake-large");
	expect(b.getModel()).toBe("opencode:prov/fake-large");
	expect(notices(events)).toEqual([expect.stringContaining("falling back to opencode:prov/fake-large")]);
});

test("a hop to an unknown model is skipped and, with the chain used up, the original error is surfaced", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:nope"] });
	const events: AgentEvent[] = [];
	await expect(b.send("QUOTATHROW", (e) => events.push(e))).rejects.toThrow(/RESOURCE_EXHAUSTED/);
	expect(b.getModel()).toBe("fake-large");
	expect(notices(events)).toEqual([expect.stringContaining("falling back to opencode:nope/fake-large"), expect.stringContaining("Could not switch to opencode:nope/fake-large")]);
});

test("a hop that fails to start moves on to the next entry", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:nope", "opencode:prov/fake-small"] });
	const events: AgentEvent[] = [];
	const res = await b.send("QUOTA", (e) => events.push(e));
	expect(res.text).toContain("model=prov/fake-small");
	expect(b.getModel()).toBe("opencode:prov/fake-small");
	expect(notices(events)).toHaveLength(3);
});

test("no hop once the turn produced output, nor for other errors", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
	// A tool call and text, then the error line: real output was produced.
	const res = await b.send("APIERROR", () => {});
	expect(res.stopReason).toBe("error");
	expect(b.getModel()).toBe("fake-large");
	expect(await b.send("FAIL", () => {}).catch((e: Error) => e.message)).toContain("boom");
	expect(b.getModel()).toBe("fake-large");
});

test("an exhausted chain surfaces the original failure and keeps the chosen model", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:nope"] });
	const res = await b.send("QUOTA", () => {});
	expect(res.stopReason).toBe("error");
	expect(res.text).toContain("RESOURCE_EXHAUSTED");
	expect(b.getModel()).toBe("fake-large");
});

test("a fallback chain that fails across agents resumes the original agy conversation", async () => {
	process.env.MOCK_ACP_RESUME = "1";
	try {
		const b = make({ model: "fake-large", fallbackModels: ["opencode:nope"] });
		await b.send("a", () => {});
		await b.reset();
		expect((await b.send("b", () => {})).text).toContain("session=mock-2");
		// The hop starts OpenCode (ending agy) before the unknown model fails it.
		expect((await b.send("QUOTA", () => {})).stopReason).toBe("error");
		// A fresh agy numbers sessions from 1 again, so mock-2 shows the conversation was resumed.
		expect((await b.send("c", () => {})).text).toContain("session=mock-2");
	} finally {
		delete process.env.MOCK_ACP_RESUME;
	}
});

test("setModel to an opencode id restarts under OpenCode with a new session, and clears the chain", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
	expect((await b.send("a", () => {})).text).toContain("session=mock-1");
	await b.setModel("opencode:prov/fake-large");
	const res = await b.send("b", () => {});
	expect(res.text).toContain("model=prov/fake-large thought=high mode=build");
	expect(res.text).toContain("session=mock-1");
	expect(await b.usage()).toBeUndefined();
	await b.setModel("fake-small");
	expect((await b.send("QUOTA", () => {})).stopReason).toBe("error");
	expect(await b.setModel("opencode:nope").catch((e: Error) => e.message)).toMatch(/unknown opencode model "nope"/);
	expect(b.getModel()).toBe("fake-small");
});

test("isQuotaExhausted recognizes quota and rate-limit failures only", () => {
	expect(isQuotaExhausted("⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.")).toBe(true);
	expect(isQuotaExhausted(new Error("Quota exceeded for quota metric"))).toBe(true);
	expect(isQuotaExhausted("rate limit reached")).toBe(true);
	expect(isQuotaExhausted("Too Many Requests")).toBe(true);
	expect(isQuotaExhausted("⚠ NOT_FOUND (code 404): Requested entity was not found.")).toBe(false);
	expect(isQuotaExhausted("tool crashed")).toBe(false);
});

test("a chain exhausted on a resumed session restores it and tells onSessionId", async () => {
	process.env.MOCK_ACP_RESUME = "1";
	try {
		const ids: (string | undefined)[] = [];
		const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"], resumeSessionId: "saved-9", onSessionId: (id) => ids.push(id) });
		const events: AgentEvent[] = [];
		const res = await b.send("QUOTABOTH", (e) => events.push(e));
		expect(res.stopReason).toBe("error");
		expect(res.text).toContain("RESOURCE_EXHAUSTED");
		expect(notices(events)).toHaveLength(1);
		expect(b.getModel()).toBe("fake-large");
		expect(ids.at(-1)).toBe("saved-9");
		expect((await b.send("next", () => {})).text).toContain("session=saved-9");
	} finally {
		delete process.env.MOCK_ACP_RESUME;
	}
});

test("a failed cross-agent setModel keeps the saved session, and a second invalid one is rejected too", async () => {
	const ids: (string | undefined)[] = [];
	const b = make({ model: "fake-large", onSessionId: (id) => ids.push(id) });
	await b.send("a", () => {});
	expect(ids).toEqual(["mock-1"]);
	expect(await b.setModel("opencode:nope").catch((e: Error) => e.message)).toMatch(/unknown opencode model/);
	expect(await b.setModel("opencode:nope").catch((e: Error) => e.message)).toMatch(/unknown opencode model/);
	expect(ids).toEqual(["mock-1"]);
	expect(b.getModel()).toBe("fake-large");
	// No process running: still validated at once.
	const fresh = make({ model: "fake-large" });
	expect(await fresh.setModel("opencode:nope").catch((e: Error) => e.message)).toMatch(/unknown opencode model/);
});

test("an OpenCode quota message without an error code fails the turn and names the failure", async () => {
	const b = make({ model: "opencode:prov/fake-large" });
	const res = await b.send("PLANLIMIT", () => {});
	expect(res.stopReason).toBe("error");
	expect(res.error).toBe("opencode: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 20h38m.");
	// After real output too, without a hop.
	const events: AgentEvent[] = [];
	const after = await make({ model: "opencode:prov/fake-large", fallbackModels: ["fake-large"] }).send(`VERBATIM Reading the diff.\n${LIMIT_LINES[0]}`, (e) => events.push(e));
	expect(after).toMatchObject({ stopReason: "error", error: `opencode: ${LIMIT_LINES[0]!.slice(2)}` });
	expect(notices(events)).toEqual([]);
});

test("a reply that only talks about a quota or rate limit on its last line is not a failure", async () => {
	const lines = [
		"⚠ The rate limit path has no test",
		"⚠ The usage limit card duplicates parseLimitError",
		"⚠️ Note: e2e tests were skipped because of the API rate limit",
		"⚠ Note: `rateLimit` is never reset",
		"⚠ the quota code has no tests",
		"⚠ Too many requests are sent by the poller; debounce it",
		"⚠ The rate limited path has no test",
		"⚠ Quota exceeded errors are swallowed in session.ts",
		"⚠ insufficient_quota is not handled anywhere",
		"⚠ You have exhausted your retries here without logging",
		"⚠ The usage limit reached card has no test",
		"⚠ Too many requests: the poller is not debounced",
		"⚠ Quota exceeded: the test never asserts it",
		"⚠ insufficient_quota: not handled in session.ts",
		"⚠ Rate limited, but never retried in backend.ts",
		"⚠ You have exhausted your capacity to follow this function; split it",
	];
	for (const model of ["opencode:prov/fake-large", "fake-large"]) {
		const b = make({ model });
		for (const line of lines) {
			const res = await b.send(`VERBATIM Reviewed.\n${line}`, () => {});
			expect([line, res.text, res.stopReason, res.error]).toEqual([line, `Reviewed.\n${line}`, "end_turn", undefined]);
		}
	}
});

/** Uncoded limit errors an agent may end its reply with. */
const LIMIT_LINES = [
	"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 20h38m.",
	"⚠ You have hit your limit · resets 5pm",
	"⚠ insufficient_quota",
	"⚠ You have exhausted your capacity on this model.",
	"⚠️ Rate limit exceeded. Try again later",
	"⚠ Too many requests",
];

test("uncoded limit errors on the reply's last line fail the turn, under either agent", async () => {
	for (const model of ["opencode:prov/fake-large", "fake-large"]) {
		const b = make({ model });
		for (const line of LIMIT_LINES) {
			const res = await b.send(`VERBATIM ${line}`, () => {});
			const agent = model.startsWith("opencode:") ? "opencode" : "agy";
			expect([line, res.stopReason, res.error]).toEqual([line, "error", `${agent}: ${line.replace(/^⚠\uFE0F?\s*/, "")}`]);
		}
	}
});

test("a read-only turn idle-finished after a limit error ends as that error", async () => {
	await withSandbox({ wrap: openCodeSandbox }, async () => {
		const b = make({ readOnly: true, model: "opencode:google-ai-plan/gemini-4-neon" });
		const events: AgentEvent[] = [];
		expect(await b.send("LIMITSTALL", (e) => events.push(e))).toEqual({ text: "⚠ Individual quota reached. Resets in 1h.", stopReason: "error", error: "opencode: Individual quota reached. Resets in 1h." });
		expect(notices(events)).toEqual([expect.stringContaining("went quiet")]);
	});
});

test("an OpenCode quota message falls back, and the fallback's reply is the turn's", async () => {
	const b = make({ model: "opencode:prov/fake-large", fallbackModels: ["fake-large"] });
	const events: AgentEvent[] = [];
	const res = await b.send("PLANLIMIT", (e) => events.push(e));
	expect(res.stopReason).toBe("end_turn");
	expect(res.text).toContain("model=fake-large");
	expect(b.getModel()).toBe("fake-large");
	expect(notices(events)).toEqual([expect.stringContaining("is out of quota")]);
});

test("limit errors that fail a turn are also ones a fallback may take over", () => {
	for (const line of LIMIT_LINES) expect([line, isQuotaExhausted(line)]).toEqual([line, true]);
});

test("a fallback entry that resolves to the current model is skipped", async () => {
	const b = make({ model: "opencode:prov/fake-large", fallbackModels: ["opencode:prov", "opencode:prov/fake-large", "opencode:prov/fake-small"] });
	const events: AgentEvent[] = [];
	const res = await b.send("QUOTABOTH", (e) => events.push(e));
	expect(res.stopReason).toBe("error");
	expect(notices(events).filter((n) => n.includes("falling back to opencode:prov/fake-large"))).toEqual([]);
	expect(notices(events)).toEqual([expect.stringContaining("falling back to opencode:prov/fake-small")]);
});

test("interrupt during a hop stops the chain", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small", "opencode:prov/fake-large"] });
	const events: AgentEvent[] = [];
	const res = await b.send("QUOTA", (e) => {
		events.push(e);
		if (e.type === "notice") void b.interrupt();
	});
	expect(res.stopReason).toBe("cancelled");
	expect(notices(events)).toHaveLength(1);
	expect(b.getModel()).toBe("fake-large");
	// The interrupted hop used up no entry: the next quota failure still falls back.
	expect((await b.send("QUOTA", () => {})).text).toContain("model=prov/fake-small");
});

test("an exhausted chain that stayed in agy keeps its live session", async () => {
	const ids: (string | undefined)[] = [];
	const b = make({ model: "fake-large", fallbackModels: ["fake-small"], onSessionId: (id) => ids.push(id) });
	expect((await b.send("a", () => {})).text).toContain("session=mock-1");
	expect((await b.send("QUOTA", () => {})).stopReason).toBe("error");
	expect(b.getModel()).toBe("fake-large");
	const events: AgentEvent[] = [];
	// No resume here (the mock offers none): the same process and session carry on.
	expect((await b.send("b", (e) => events.push(e))).text).toContain("model=fake-large thought=high mode=auto session=mock-1");
	expect(notices(events)).toEqual([]);
	expect(ids).toEqual(["mock-1"]);
});

test("onNewConversation fires on a cross-agent hop and setModel, not on a same-agent hop", async () => {
	let n = 0;
	const onNewConversation = () => void n++;
	const b = make({ model: "fake-large", fallbackModels: ["fake-small", "opencode:prov/fake-small"], onNewConversation });
	await b.send("QUOTA", () => {});
	// QUOTA hits agy for fake-small too, so the chain ends on OpenCode.
	expect(b.getModel()).toBe("opencode:prov/fake-small");
	expect(n).toBe(1);
	await b.setModel("fake-large");
	expect(n).toBe(2);
	await b.setModel("fake-small");
	expect(n).toBe(2);
	const same = make({ model: "fake-large", fallbackModels: ["fake-small"], onNewConversation });
	const events: AgentEvent[] = [];
	await same.send("QUOTA", (e) => events.push(e));
	// The mock's quota error hits every agy model, so the hop is tried and undone; it is not a new conversation.
	expect(notices(events)).toEqual([expect.stringContaining("falling back to fake-small")]);
	expect(n).toBe(2);
});

test("listModels under OpenCode labels the efforts after the provider note", async () => {
	// No real agy: its list is left out when it can't be run.
	process.env.AGY_BIN = "/nonexistent/agy";
	try {
		const b = make({ model: "opencode:prov/fake-small" });
		const models = await b.listModels();
		expect(models.find((m) => m.id === "opencode:prov/fake-small")).toBeDefined();
		// The session's own options: every provider's model, ones without a value left out.
		expect(models.find((m) => m.id === "opencode:prov/fake-large")?.name).toBe("Fake Large via OpenCode (prov)");
		const effort = models.filter((o) => o.id.startsWith("opencode:google-ai-plan/"));
		expect(effort.map((o) => o.name)).toContain("Gemini 4 Neon via OpenCode (high)");
		for (const o of effort) expect(o.name).toMatch(/ via OpenCode \((low|medium|high|xhigh)\)$/);
	} finally {
		delete process.env.AGY_BIN;
	}
});

// --- steering --------------------------------------------------------------

/** Starts a STEERME turn and waits until agy is working on it. */
async function steerable(b: AcpBackend, prompt = "STEERME") {
	const events: AgentEvent[] = [];
	const started = Promise.withResolvers<void>();
	const turn = b.send(prompt, (e) => {
		events.push(e);
		if (e.type === "text" && e.text === "working") started.resolve();
	});
	await started.promise;
	return { turn, events };
}

const textOf = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.text] : []));

test("a steer mid-turn is taken over by agy: send() ends with its reply, as a new message", async () => {
	const b = make();
	const { turn, events } = await steerable(b);
	const steer = await b.steer("ANSWER banana");
	expect(steer).not.toBe(false);
	const res = await turn;
	expect(res).toEqual({ text: "working\n\nanswer: ANSWER banana", stopReason: "end_turn" });
	expect(textOf(events)).toEqual(["working", "\n\nanswer: ANSWER banana"]);
	expect(await (steer as { delivered: Promise<boolean> }).delivered).toBe(true);
});

test("a steer with no running turn is not taken", async () => {
	const b = make();
	expect(await b.steer("hello")).toBe(false);
	await b.send("hi", () => {});
	expect(await b.steer("hello")).toBe(false);
});

test("a steer under OpenCode is not taken", async () => {
	const b = make({ model: "opencode:prov/fake-large" });
	const started = Promise.withResolvers<void>();
	const turn = b.send("SLOW", (e) => e.type === "text" && started.resolve());
	await started.promise;
	expect(await b.steer("ANSWER x")).toBe(false);
	await b.interrupt();
	await turn;
});

test("a steer with images is not taken when the agent takes no images", async () => {
	const b = make();
	const { turn } = await steerable(b);
	expect(await b.steer("ANSWER x", [{ mimeType: "image/png", data: "AAAA" }])).toBe(false);
	await b.interrupt();
	await turn;
});

test("interrupt after a steer resolves the turn as cancelled", async () => {
	const b = make();
	const { turn } = await steerable(b);
	const steer = (await b.steer("STEERME again")) as { delivered: Promise<boolean> };
	await b.interrupt();
	expect((await turn).stopReason).toBe("cancelled");
	expect(await steer.delivered).toBe(false);
	expect(await b.steer("ANSWER late")).toBe(false);
});

test("a steer held during a permission request can be cancelled and is never sent; one sent directly cannot", async () => {
	const answer = Promise.withResolvers<boolean>();
	const asked = Promise.withResolvers<void>();
	const b = make({ askPermission: () => (asked.resolve(), answer.promise) });
	const { turn } = await steerable(b, "STEERME STEERPERM");
	await asked.promise;
	const steer = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean>; cancel?: () => Promise<boolean> };
	expect(steer.cancel).toBeDefined();
	expect(await steer.cancel!()).toBe(true);
	expect(await steer.delivered).toBe(false);
	expect(await steer.cancel!()).toBe(false);
	answer.resolve(true);
	await Bun.sleep(150);
	await b.interrupt();
	const res = await turn;
	expect(res.text).not.toContain("answer:");

	const c = make();
	const run = await steerable(c);
	const direct = (await c.steer("ANSWER x")) as { delivered: Promise<boolean>; cancel?: () => Promise<boolean> };
	expect(direct.cancel).toBeUndefined();
	await run.turn;
});

test("a steer during an open permission request is held until it is answered", async () => {
	const answer = Promise.withResolvers<boolean>();
	const asked = Promise.withResolvers<void>();
	const b = make({ askPermission: () => (asked.resolve(), answer.promise) });
	const { turn, events } = await steerable(b, "STEERME STEERPERM");
	await asked.promise;
	const steer = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean> };
	let delivered: boolean | undefined;
	void steer.delivered.then((d) => (delivered = d));
	await Bun.sleep(150);
	// Not sent yet: agy still waits on the permission and has replied to nothing.
	expect(delivered).toBeUndefined();
	expect(textOf(events).join("")).not.toContain("answer:");
	answer.resolve(true);
	const res = await turn;
	expect(res.text).toStartWith("working");
	expect(res.text).toContain("perm: selected");
	expect(res.text).toContain("answer: ANSWER banana");
	// The steer went out after agy had our permission reply, not ahead of it.
	expect(res.text).not.toContain("before the permission reply");
	expect(await steer.delivered).toBe(true);
});

test("a held steer is dropped when the turn is interrupted while agy asks", async () => {
	const answer = Promise.withResolvers<boolean>();
	const asked = Promise.withResolvers<void>();
	const b = make({ askPermission: () => (asked.resolve(), answer.promise) });
	const { turn } = await steerable(b, "STEERME STEERPERM");
	await asked.promise;
	const steer = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean> };
	await b.interrupt();
	expect((await turn).stopReason).toBe("cancelled");
	expect(await steer.delivered).toBe(false);
});

test("a steer the agent refuses is not delivered and the turn carries on with the original request", async () => {
	const b = make();
	const { turn, events } = await steerable(b);
	const steer = (await b.steer("REFUSE this")) as { delivered: Promise<boolean> };
	expect(await steer.delivered).toBe(false);
	// The original request is still running: only a cancel (or a later steer) ends it.
	await Bun.sleep(100);
	const second = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean> };
	const res = await turn;
	expect(res).toEqual({ text: "working\n\nanswer: ANSWER banana", stopReason: "end_turn" });
	expect(await second.delivered).toBe(true);
	expect(textOf(events).join("")).not.toContain("REFUSE");
});

test("a refused steer leaves the turn's original reply when it ends by itself", async () => {
	const b = make();
	const { turn } = await steerable(b);
	const steer = (await b.steer("REFUSE this")) as { delivered: Promise<boolean> };
	expect(await steer.delivered).toBe(false);
	await b.interrupt();
	expect(await turn).toEqual({ text: "working", stopReason: "cancelled" });
});

test("a steer sent after another is held behind it while agy asks", async () => {
	const answer = Promise.withResolvers<boolean>();
	const asked = Promise.withResolvers<void>();
	const b = make({ askPermission: () => (asked.resolve(), answer.promise) });
	const { turn } = await steerable(b, "STEERME STEERPERM");
	await asked.promise;
	const first = (await b.steer("ANSWER one")) as { delivered: Promise<boolean> };
	const second = (await b.steer("ANSWER two")) as { delivered: Promise<boolean> };
	answer.resolve(true);
	const res = await turn;
	expect(res.text).toContain("answer: ANSWER two");
	expect(await first.delivered).toBe(true);
	expect(await second.delivered).toBe(true);
});

test("a refused steer does not split the reply that carries on", async () => {
	const b = make();
	const { turn, events } = await steerable(b, "STEERME CONTINUE");
	const steer = (await b.steer("REFUSE this")) as { delivered: Promise<boolean> };
	expect(await steer.delivered).toBe(false);
	expect(await turn).toEqual({ text: "working more", stopReason: "end_turn" });
	expect(textOf(events)).toEqual(["working", " more"]);
});

test("a refused steer leaves the message state alone when the turn made a tool call meanwhile", async () => {
	const b = make();
	const { turn, events } = await steerable(b, "STEERME CONTINUE TOOLAFTER");
	const steer = (await b.steer("REFUSE this")) as { delivered: Promise<boolean> };
	expect(await steer.delivered).toBe(false);
	await turn;
	// Text after a tool call is a new message, refused steer or not.
	expect(textOf(events)).toEqual(["working", "\n\n more"]);
});

test("a steer can be taken while the turn has said nothing yet", async () => {
	const b = make();
	const turn = b.send("STEERME NOREPLY", () => {});
	await Bun.sleep(300);
	const steer = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean> };
	expect(await turn).toEqual({ text: "answer: ANSWER banana", stopReason: "end_turn" });
	expect(await steer.delivered).toBe(true);
});

test("a superseded request that fails does not end the turn while the steer runs", async () => {
	const b = make();
	const turn = b.send("STEERME NOREPLY HANDOVERERR", () => {});
	await Bun.sleep(300);
	// The steer replaces the first request, which the mock then fails (as agy can when it hands over); the steer's reply stands.
	const steer = (await b.steer("ANSWER banana")) as { delivered: Promise<boolean> };
	const res = await turn;
	expect(res.text).toBe("answer: ANSWER banana");
	expect(await steer.delivered).toBe(true);
});

test("steers agy took, with their images, go to the fallback model", async () => {
	process.env.MOCK_ACP_IMAGE = "1";
	try {
		const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
		const events: AgentEvent[] = [];
		const turn = b.send("STEERME NOREPLY", (e) => events.push(e));
		await Bun.sleep(300);
		await b.steer("QUOTA please", [PNG]);
		const res = await turn;
		expect(b.getModel()).toBe("opencode:prov/fake-small");
		expect(res.text).toContain("echo: STEERME NOREPLY\n\nQUOTA please");
		// Once under agy (the steer's own request), once under the fallback (the retried prompt).
		expect(events.filter((e) => e.type === "image")).toHaveLength(2);
	} finally {
		delete process.env.MOCK_ACP_IMAGE;
	}
});

test("steers survive an unknown-model retry followed by a fallback hop", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
	const turn = b.send("STEERME NOREPLY", () => {});
	await Bun.sleep(300);
	await b.steer("UNKNOWN QUOTA please");
	const res = await turn;
	expect(b.getModel()).toBe("opencode:prov/fake-small");
	expect(res.text).toContain("echo: STEERME NOREPLY\n\nUNKNOWN QUOTA please");
});

test("a steer agy never took is not carried to the fallback model", async () => {
	const b = make({ model: "fake-large", fallbackModels: ["opencode:prov/fake-small"] });
	const turn = b.send("STEERME NOREPLY", () => {});
	await Bun.sleep(300);
	const refused = await b.steer("REFUSE me");
	expect(refused).not.toBe(false);
	expect(await (refused as { delivered: Promise<boolean> }).delivered).toBe(false);
	const taken = (await b.steer("QUOTA please")) as { delivered: Promise<boolean> };
	const res = await turn;
	expect(await taken.delivered).toBe(true);
	expect(b.getModel()).toBe("opencode:prov/fake-small");
	expect(res.text).toContain("echo: STEERME NOREPLY\n\nQUOTA please");
	expect(res.text).not.toContain("REFUSE");
});

test("a denial with a message is a plain rejection", async () => {
	const b = make({ askPermission: async () => ({ allow: false, message: "not here" }) });
	expect(await outcome(b, "PERM execute rm x")).toEqual(REJECT);
});

// --- host instructions and MCP servers ----------------------------------------

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
	Object.assign(process.env, env);
	try {
		return await fn();
	} finally {
		for (const k of Object.keys(env)) delete process.env[k];
	}
}

type Call = { method: string; params: { _meta?: unknown; mcpServers?: { name: string; type?: string }[]; prompt?: { type: string; text?: string }[] } };
/** What the mock agent received so far (a REPORT prompt asks for it; that prompt itself is not in the list). */
async function report(b: AcpBackend): Promise<Call[]> {
	return JSON.parse((await b.send("REPORT", () => {})).text);
}
const promptTexts = (calls: Call[]) => calls.filter((c) => c.method === "prompt").map((c) => (c.params.prompt ?? []).map((p) => p.text ?? ""));
const meta = (text: string) => ({ antigravity: { systemPrompt: { append: text } } });

test("instructions go in session/new's systemPrompt meta, once per conversation", () =>
	withEnv({ MOCK_ACP_SYSPROMPT: "1" }, async () => {
		let n = 0;
		const b = make({ instructions: () => ` You are a tutor ${++n}. ` });
		await b.send("one", () => {});
		await b.send("two", () => {});
		const first = (await report(b)).filter((c) => c.method !== "prompt");
		expect(first.map((c) => c.method)).toEqual(["new"]);
		expect(first[0]!.params._meta).toEqual(meta("You are a tutor 1."));
		// No copy in the prompts.
		expect(promptTexts(await report(b)).flat().join("")).not.toContain("tutor");
		await b.reset();
		await b.send("three", () => {});
		const news = (await report(b)).filter((c) => c.method === "new");
		expect(news.map((c) => c.params._meta)).toEqual([meta("You are a tutor 1."), meta("You are a tutor 2.")]);
	}));

test("instructions are not sent when resuming a session, but are when the resume falls back", () =>
	withEnv({ MOCK_ACP_SYSPROMPT: "1", MOCK_ACP_RESUME: "1" }, async () => {
		const resumed = make({ instructions: "Be a tutor.", resumeSessionId: "saved-1" });
		await resumed.send("hi", () => {});
		const calls = (await report(resumed)).filter((c) => c.method !== "prompt");
		expect(calls.map((c) => c.method)).toEqual(["resume"]);
		expect(calls[0]!.params._meta).toBeUndefined();
		const fallback = make({ instructions: "Be a tutor.", resumeSessionId: "gone-1", onNotice: () => {} });
		await fallback.send("hi", () => {});
		const fb = (await report(fallback)).filter((c) => c.method !== "prompt");
		expect(fb.map((c) => c.method)).toEqual(["resume", "new"]);
		expect(fb[1]!.params._meta).toEqual(meta("Be a tutor."));
	}));

test("no instructions, no meta", () =>
	withEnv({ MOCK_ACP_SYSPROMPT: "1" }, async () => {
		const b = make({ instructions: "  " });
		await b.send("hi", () => {});
		expect((await report(b))[0]!.params._meta).toBeUndefined();
	}));

test("without the systemPrompt meta, instructions are the first block of the first prompt only", async () => {
	const b = make({ instructions: "Be a tutor." });
	await b.send("one", () => {});
	await b.send("two", () => {});
	const calls = await report(b);
	expect(calls.find((c) => c.method === "new")!.params._meta).toBeUndefined();
	const [first, second] = promptTexts(calls);
	expect(first).toHaveLength(2);
	expect(first![0]).toContain("Be a tutor.");
	expect(first![1]).toBe("one");
	expect(second).toEqual(["two"]);
	// A new conversation delivers them again.
	await b.reset();
	await b.send("three", () => {});
	const third = promptTexts(await report(b)).at(-1)!;
	expect(third[0]).toContain("Be a tutor.");
});

test("instructions that were not delivered (a failed first prompt) are sent with the retry", async () => {
	const b = make({ instructions: "Be a tutor." });
	await expect(b.send("FAIL", () => {})).rejects.toThrow();
	await b.send("again", () => {});
	const prompts = promptTexts(await report(b));
	expect(prompts[0]![0]).toContain("Be a tutor.");
	expect(prompts[1]![0]).toContain("Be a tutor.");
});

test("mcpServers reach session/new, resume and load; the default is none", async () => {
	const learn: McpServer = { type: "http", name: "learn", url: "http://127.0.0.1:1/mcp", headers: [] };
	const stdio: McpServer = { name: "fs", command: "x", args: [], env: [] };
	await withEnv({ MOCK_ACP_MCP: "http" }, async () => {
		const plain = make();
		await plain.send("hi", () => {});
		expect((await report(plain))[0]!.params.mcpServers).toEqual([]);
		const b = make({ mcpServers: () => [learn, stdio] });
		await b.send("hi", () => {});
		expect((await report(b)).find((c) => c.method === "new")!.params.mcpServers).toEqual([learn, stdio]);
	});
	await withEnv({ MOCK_ACP_MCP: "http", MOCK_ACP_RESUME: "1" }, async () => {
		const b = make({ mcpServers: [learn], resumeSessionId: "saved-2" });
		await b.send("hi", () => {});
		const c = (await report(b))[0]!;
		expect(c.method).toBe("resume");
		expect(c.params.mcpServers).toEqual([learn]);
	});
	await withEnv({ MOCK_ACP_MCP: "http", MOCK_ACP_LOAD: "1" }, async () => {
		const b = make({ mcpServers: [learn], resumeSessionId: "saved-3" });
		await b.send("hi", () => {});
		const c = (await report(b))[0]!;
		expect(c.method).toBe("load");
		expect(c.params.mcpServers).toEqual([learn]);
	});
});

test("an MCP server the agent can't use is dropped with a notice", () =>
	withEnv({ MOCK_ACP_MCP: "http" }, async () => {
		const notices: string[] = [];
		const sse: McpServer = { type: "sse", name: "old", url: "http://x/sse", headers: [] };
		const http: McpServer = { type: "http", name: "learn", url: "http://x/mcp", headers: [] };
		const b = make({ mcpServers: [sse, http], onNotice: (t) => notices.push(t) });
		await b.send("hi", () => {});
		expect((await report(b))[0]!.params.mcpServers).toEqual([http]);
		expect(notices).toEqual([`agy can't use MCP server "old" (sse is not supported; it accepts stdio, http); its tools are unavailable.`]);
		await withEnv({ MOCK_ACP_MCP: "" }, async () => {
			const none = make({ mcpServers: [http] });
			await none.send("hi", () => {});
			expect((await report(none))[0]!.params.mcpServers).toEqual([]);
		});
	}));

test("an agy MCP call is shown as mcp__<server>__<tool> with the tool's arguments, and asked as such", async () => {
	const asked: { tool: string; summary: string; detail?: string }[] = [];
	const b = make({ mcpServers: [{ type: "http", name: "learn", url: "http://x/mcp", headers: [] }], askPermission: async (r) => (asked.push(r), true) });
	const events: AgentEvent[] = [];
	await b.send("MCPCALL learn exam_open", (e) => events.push(e));
	const input = { topic: "fractions" };
	expect(events.filter((e) => e.type === "tool")).toEqual([
		{ type: "tool", id: "c1", name: "mcp__learn__exam_open", summary: "fractions", status: "started", input },
		{ type: "tool", id: "c1", name: "mcp__learn__exam_open", summary: "fractions", status: "completed", output: "exam opened" },
	]);
	expect(asked).toEqual([{ tool: "mcp__learn__exam_open", summary: "fractions", detail: JSON.stringify(input, null, 2) }]);
});

test("read-only lets the host's MCP servers through askPermission and refuses other servers", () =>
	withEnv({ MOCK_ACP_MCP: "http" }, async () => {
		const asked: string[] = [];
		const b = make({ readOnly: true, mcpServers: [{ type: "http", name: "learn", url: "http://x/mcp", headers: [] }], askPermission: async (r) => (asked.push(r.tool), true) });
		const mine = await b.send("MCPCALL learn exam_open", () => {});
		expect(mine.text).toBe("");
		expect(asked).toEqual(["mcp__learn__exam_open"]);
		const events: AgentEvent[] = [];
		await b.send("MCPCALL other do_it", (e) => events.push(e));
		expect(asked).toEqual(["mcp__learn__exam_open"]);
		expect(events.find((e) => e.type === "tool" && e.status === "failed")).toBeDefined();
	}));

test("read-only refuses calls to a host server the agent was not given (its transport is unsupported)", () =>
	withEnv({ MOCK_ACP_MCP: "http" }, async () => {
		const asked: string[] = [];
		// Dropped: sse isn't advertised, so a "learn" server agy has of its own is not the host's.
		const b = make({ readOnly: true, mcpServers: [{ type: "sse", name: "learn", url: "http://x/sse", headers: [] }], askPermission: async (r) => (asked.push(r.tool), true), onNotice: () => {} });
		const events: AgentEvent[] = [];
		await b.send("MCPCALL learn exam_open", (e) => events.push(e));
		expect(asked).toEqual([]);
		expect(events.find((e) => e.type === "tool" && e.status === "failed")).toBeDefined();
	}));

test("the sandbox is told the hosts of the host's MCP servers", async () => {
	const { state, wrap } = mockSandbox();
	await withSandbox({ wrap }, async () => {
		const b = make({ readOnly: true, mcpServers: [{ type: "http", name: "learn", url: "https://tutor.example.com:8443/mcp", headers: [] }] });
		await b.send("hi", () => {});
		expect(state.opts).toEqual([{ hosts: mcpHosts([{ type: "http", url: "https://tutor.example.com:8443/mcp" }]) }]);
		expect(state.opts[0]!.hosts!.length).toBeGreaterThan(0);
	});
});
