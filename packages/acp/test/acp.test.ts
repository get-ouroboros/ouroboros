import { afterEach, beforeEach, expect, test } from "bun:test";
import { AcpBackend, acpTimings, agyQuestions, batchSummary, toolSummary } from "../src/backend.ts";
import { createBackend } from "@zolbooo/ouroboros-server";
import { ACP_BACKENDS } from "../src/index.ts";
import { type AgentEvent, type BackendOptions, parseAgyEffort } from "@zolbooo/ouroboros-protocol/types";

process.env.OUROBOROS_ACP_CMD = `bun ${import.meta.dir}/mock-acp-agent.ts`;

const backends: AcpBackend[] = [];
function make(opts: Partial<BackendOptions> = {}): AcpBackend {
	const b = new AcpBackend({ role: "simplifier", cwd: import.meta.dir, model: "fake-large", readOnly: false, ...opts });
	backends.push(b);
	return b;
}

const defaultTimings = { ...acpTimings };
beforeEach(() => {
	Object.assign(acpTimings, { idleFinishMs: 300, watchdogMs: 50, killGraceMs: 200, queueNoticeMs: 100 });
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
	expect(res.text).toBe("echo: hello [model=fake-large mode=default session=mock-1]");
	expect(events).toEqual([
		{ type: "thinking", text: "pondering" },
		{ type: "tool", id: "t1", name: "Read", summary: "Read notes.txt", status: "started" },
		{ type: "tool", id: "t1", name: "Read", summary: "Read notes.txt", status: "completed" },
		{ type: "text", text: "echo: hello" },
		{ type: "text", text: " [model=fake-large mode=default session=mock-1]" },
	]);
});

test("readOnly applies plan mode; setModel switches model", async () => {
	const b = make({ readOnly: true });
	expect((await b.send("a", () => {})).text).toContain("model=fake-large mode=plan");
	await b.setModel("fake-small");
	expect(b.getModel()).toBe("fake-small");
	expect((await b.send("b", () => {})).text).toContain("model=fake-small mode=plan");
	await expect(b.setModel("nope")).rejects.toThrow(/unknown agy model "nope"/);
	expect(b.getModel()).toBe("fake-small");
});

test("reset starts a new session with the same config", async () => {
	const b = make({ readOnly: true });
	expect((await b.send("a", () => {})).text).toContain("session=mock-1");
	await b.reset();
	const text = (await b.send("b", () => {})).text;
	expect(text).toContain("session=mock-2");
	expect(text).toContain("model=fake-large mode=plan");
});

test("interrupt resolves the turn as cancelled", async () => {
	const b = make();
	const started = Promise.withResolvers<void>();
	const turn = b.send("SLOW", (e) => e.type === "text" && started.resolve());
	await started.promise;
	await b.interrupt();
	expect(await turn).toEqual({ text: "working", stopReason: "cancelled" });
});

test("listModels reads the model config option", async () => {
	expect(await make().listModels()).toEqual([
		{ id: "fake-small", name: "Fake Small" },
		{ id: "fake-large", name: "Fake Large" },
	]);
});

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

test("resumeSessionId: loads the session when the agent supports session/load", async () => {
	process.env.MOCK_ACP_LOAD = "1";
	try {
		const ids: (string | undefined)[] = [];
		const b = make({ resumeSessionId: "saved-7", onSessionId: (id) => ids.push(id) });
		const res = await b.send("hi", () => {});
		expect(res.text).toBe("echo: hi [model=fake-large mode=default session=saved-7]");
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
	const { agyToolJson, agyToolOutput } = await import("@zolbooo/ouroboros-server/backends/tool-detail");
	const json = JSON.stringify({ toolSummary: "List src files", output: "a.ts\nb.ts", exitCode: 0 });
	const o = agyToolJson([{ type: "content", content: { type: "text", text: json } }]);
	expect(o?.toolSummary).toBe("List src files");
	expect(agyToolOutput(o!)).toBe("output:\na.ts\nb.ts\nexitCode: 0");
	expect(agyToolOutput({ toolSummary: "x", output: "hi" })).toBe("hi");
	expect(agyToolJson("ls -la")).toBeUndefined();
	expect(agyToolJson("{not json")).toBeUndefined();
	expect(agyToolJson({ foo: 1 })).toBeUndefined();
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

test("a first turn waits while another agy conversation is starting, and says so", async () => {
	const a = make();
	const b = make();
	const ta = a.send("QUIET", () => {});
	await Bun.sleep(50);
	const events: AgentEvent[] = [];
	const tb = b.send("hello", (e) => events.push(e));
	await Bun.sleep(250);
	expect(notices(events)).toEqual([expect.stringContaining("Waiting for another agy conversation")]);
	await a.interrupt();
	await ta;
	expect((await tb).text).toContain("echo: hello");
});

test("agy turns run in parallel once their conversations have started", async () => {
	const a = make();
	const b = make();
	const started = Promise.withResolvers<void>();
	const ta = a.send("SLOW", (e) => e.type === "text" && started.resolve());
	await started.promise;
	const events: AgentEvent[] = [];
	const res = await b.send("hello", (e) => events.push(e));
	expect(res.text).toContain("echo: hello");
	expect(notices(events)).toEqual([]);
	await a.interrupt();
	await ta;
});

test("agy's ask_question reaches askQuestion and the answers go back as the next prompt", async () => {
	const asked: unknown[] = [];
	const b = make({ askQuestion: async (qs) => (asked.push(qs), [{ selected: ["blue"] }]) });
	const r = await b.send("ASK me", () => {});
	expect(asked).toEqual([[{ question: "Which color?", header: "", multiSelect: false, options: [{ label: "red", description: "" }, { label: "blue", description: "" }, { label: "Other", description: "" }] }]]);
	expect(r.stopReason).toBe("end_turn");
	expect(r.text).toContain("asked");
	expect(r.text).toContain("Answer: blue");
});

test("a dismissed agy question ends the turn without a follow-up", async () => {
	const b = make({ askQuestion: async () => undefined });
	const r = await b.send("ASK me", () => {});
	expect(r.text).toBe("asked");
});

test("interrupt while waiting for answers cancels the turn", async () => {
	const b = make({ askQuestion: () => new Promise(() => {}) });
	const p = b.send("ASK me", () => {});
	await Bun.sleep(300);
	await b.interrupt();
	expect((await p).stopReason).toBe("cancelled");
});

test("agyQuestions ignores ordinary tool calls", () => {
	expect(agyQuestions({ toolCallId: "x", title: "Read a", kind: "read", rawInput: { path: "a" } })).toBeUndefined();
});

test("agy backend from createBackend is an AcpBackend that answers sync getters without connecting", async () => {
	const b = createBackend("agy", { role: "simplifier", cwd: import.meta.dir, model: "gemini-4-neon-medium", readOnly: true }, ACP_BACKENDS);
	expect(b).toBeInstanceOf(AcpBackend);
	expect(b.kind).toBe("agy");
	expect(b.getModel()).toBe("gemini-4-neon-medium");
	expect(b.getEffort()).toBe("medium");
	expect("steer" in b).toBe(false);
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
