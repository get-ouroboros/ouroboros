import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { nextMessage } from "../src/backends/claude.ts";
import { TaskTracker } from "../src/backends/tasks.ts";
import { Session } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";
import { result, Scripted, sys } from "./scripted-query.ts";

const started = (id: string, extra: Record<string, unknown> = {}) => sys({ subtype: "task_started", task_id: id, description: `task ${id}`, task_type: "local_bash", tool_use_id: `tool-${id}`, is_backgrounded: true, ...extra });
const notified = (id: string, status = "completed", extra: Record<string, unknown> = {}) => sys({ subtype: "task_notification", task_id: id, status, output_file: "/out", summary: `${id} ${status}`, ...extra });

test("task messages become task events; foreground and ambient tasks stay hidden", () => {
	let now = 1000;
	const t = new TaskTracker(() => now, (f) => `output of ${f}`);
	expect(t.handle(started("a"))).toEqual([{ type: "task", id: "a", status: "running", kind: "local_bash", description: "task a", toolId: "tool-a", startedAt: 1000 }]);
	expect(t.handle(started("fg", { is_backgrounded: false }))).toEqual([]);
	expect(t.handle(started("amb", { ambient: true }))).toEqual([]);
	expect(t.running()).toBe(1);
	// A foreground task moved to the background shows up from then on.
	expect(t.handle(sys({ subtype: "task_updated", task_id: "fg", patch: { is_backgrounded: true } }))[0]).toMatchObject({ id: "fg", status: "running" });
	expect(t.running()).toBe(2);
	expect(t.handle(sys({ subtype: "task_progress", task_id: "a", description: "x", usage: {}, summary: "halfway" }))[0]).toMatchObject({ summary: "halfway" });
	now = 3000;
	expect(t.handle(notified("a"))).toEqual([{ type: "task", id: "a", status: "completed", kind: "local_bash", description: "task a", toolId: "tool-a", startedAt: 1000, endedAt: 3000, summary: "a completed", output: "output of /out" }]);
	expect(t.running()).toBe(1);
	expect(t.abandon()).toEqual([expect.objectContaining({ id: "fg", status: "stopped" })]);
});

test("a subagent's output file (its transcript) is not shown; a killed task reads as stopped", () => {
	const t = new TaskTracker(() => 0, () => "transcript");
	t.handle(started("a", { task_type: "local_agent" }));
	expect(t.handle(sys({ subtype: "task_updated", task_id: "a", patch: { status: "killed" } }))[0]).toMatchObject({ status: "stopped" });
	expect(t.handle(notified("a", "stopped"))[0]?.output).toBeUndefined();
});

test("the SDK's live set decides what is running, and adds tasks it reports first", () => {
	const t = new TaskTracker(() => 0, () => undefined);
	t.handle(started("a"));
	const ev = t.handle(sys({ subtype: "background_tasks_changed", tasks: [{ task_id: "b", task_type: "monitor", description: "watch", parent_task_id: "a" }, { task_id: "w", task_type: "x", description: "", ambient: true }] }));
	expect(ev).toEqual([{ type: "task", id: "b", status: "running", kind: "monitor", description: "watch", parentId: "tool-a", startedAt: 0 }]);
	// a missed task_notification for "a" cannot keep the turn open
	expect(t.running()).toBe(1);
	t.handle(sys({ subtype: "background_tasks_changed", tasks: [] }));
	expect(t.running()).toBe(0);
});

test("nextMessage settles when nothing arrives in time", async () => {
	const never: AsyncIterator<number> = { next: () => new Promise(() => {}) };
	expect(await nextMessage(never, 5)).toBe("settled");
	const one: AsyncIterator<number> = { next: async () => ({ value: 1, done: false }) };
	expect(await nextMessage(one, 1000)).toEqual({ value: 1, done: false });
});

const text = (t: string) => ({ type: "stream_event", parent_tool_use_id: null, session_id: "s", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } } });
const tick = () => new Promise((r) => setTimeout(r, 10));

test("a turn whose result arrives while background tasks run stays open for the model's later replies", async () => {
	const b = new Scripted();
	const events: AgentEvent[] = [];
	let done = false;
	const turn = b.send("build", (e) => events.push(e)).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(text("starting tests"), started("t1"), result);
	await tick();
	expect(done).toBe(false);
	await b.stopTask("t1");
	expect(b.q!.stopped).toEqual(["t1"]);
	// The task ends; the CLI wakes the model, which replies after the first result.
	b.q!.push(notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }), text("tests passed"), result);
	const r = await turn;
	expect(r.text).toBe("starting teststests passed");
	expect(events.filter((e) => e.type === "task").map((e) => (e as { status: string }).status)).toEqual(["running", "completed"]);
});

test("a turn closes once its tasks settled and the CLI is idle, without a later result", async () => {
	const b = new Scripted();
	const turn = b.send("build", () => {});
	await b.ready;
	b.q!.push(started("t1"), result, notified("t1", "stopped"), sys({ subtype: "session_state_changed", state: "idle" }));
	expect((await turn).stopReason).toBe("end_turn");
});

const messageStart = { type: "stream_event", parent_tool_use_id: null, session_id: "s", event: { type: "message_start", message: { id: "m2" } } };

test("a turn closes when the model does not wake within the settle wait after its tasks finish", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	const turn = b.send("build", () => {});
	await b.ready;
	b.q!.push(started("t1"), result, notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }));
	expect((await turn).stopReason).toBe("end_turn");
});

test("a model woken by its tasks keeps the turn open while a foreground tool runs past the settle wait", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(text("delegating"), started("t1"), result);
	// The task ends and the model wakes, then runs a long foreground command (a test run) that sends nothing.
	b.q!.push(notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }), messageStart);
	await new Promise((r) => setTimeout(r, 80));
	expect(done).toBe(false);
	b.q!.push(text(" all green"), result);
	const r = await turn;
	expect(r.text).toBe("delegating all green");
});

test("the CLI's running state keeps a woken turn open until it goes idle", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(started("t1"), result, notified("t1"), sys({ subtype: "session_state_changed", state: "running" }));
	await new Promise((r) => setTimeout(r, 80));
	expect(done).toBe(false);
	b.q!.push(sys({ subtype: "session_state_changed", state: "idle" }));
	expect((await turn).stopReason).toBe("end_turn");
});

test("a steer sent while the turn waits on its tasks keeps it open past idle until the steer is answered", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(started("t1"), result);
	await tick();
	// The user stops the task with a message: the CLI goes idle before it reads the steer.
	await b.stopTask("t1");
	const steer = await b.steer("look at the tokens instead");
	if (!steer) throw new Error("steer refused");
	const sent = await b.q!.nextPrompt();
	b.q!.push(notified("t1", "stopped"), sys({ subtype: "session_state_changed", state: "idle" }));
	await new Promise((r) => setTimeout(r, 80));
	expect(done).toBe(false);
	b.q!.push({ ...text("on it"), user_message_uuid: sent.uuid }, { ...result, user_message_uuid: sent.uuid });
	expect((await turn).text).toBe("on it");
	expect(await steer.delivered).toBe(true);
});

test("cancelling the only unanswered steer after the prompt's result ends the turn", async () => {
	const b = new Scripted();
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(text("built"));
	const steer = await b.steer("also tests");
	if (!steer) throw new Error("steer refused");
	// The result answers only the prompt; the steer is still unanswered.
	b.q!.push(result);
	await tick();
	expect(done).toBe(false);
	if (typeof steer !== "object" || !steer.cancel) throw new Error("not cancellable");
	// The query has read it already, so the withdrawal goes through the query.
	await b.q!.nextPrompt();
	expect(await steer.cancel()).toBe(true);
	expect(b.q!.cancelAsked).toHaveLength(1);
	expect(await steer.delivered).toBe(false);
	expect(await turn).toMatchObject({ text: "built", stopReason: "end_turn" });
});

test("a cancel later in the turn does not end it on an earlier result that waited on a steer", async () => {
	const b = new Scripted();
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(text("built"));
	if (!(await b.steer("also tests"))) throw new Error("steer refused");
	// The first result answers only the prompt; the second answers the steer while a task runs.
	b.q!.push(result);
	await tick();
	const sent = await b.q!.nextPrompt();
	b.q!.push(started("t1"), text(" tested"), { ...result, user_message_uuid: sent.uuid });
	await tick();
	// The task ends and wakes the model, which starts replying.
	b.q!.push(notified("t1"), messageStart, text(" more"));
	await tick();
	const steer = await b.steer("never mind");
	if (typeof steer !== "object" || !steer.cancel) throw new Error("not cancellable");
	expect(await steer.cancel()).toBe(true);
	await tick();
	expect(done).toBe(false);
	b.q!.push(result);
	expect((await turn).text).toContain("more");
});

test("cancelling a pending steer lets a turn waiting on settled tasks close", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(started("t1"), result);
	await tick();
	const steer = await b.steer("look at the tokens instead");
	if (typeof steer !== "object" || !steer.cancel) throw new Error("not cancellable");
	b.q!.push(notified("t1", "stopped"), sys({ subtype: "session_state_changed", state: "idle" }));
	await new Promise((r) => setTimeout(r, 80));
	// The unanswered steer holds the turn open past idle.
	expect(done).toBe(false);
	expect(await steer.cancel()).toBe(true);
	expect((await turn).stopReason).toBe("end_turn");
});

test("an API retry before a woken model's first output keeps the turn open past the settle wait", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	b.q!.push(started("t1"), result, notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }));
	b.q!.push(sys({ subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 20000, error_status: 529, error: "overloaded" }));
	await new Promise((r) => setTimeout(r, 80));
	expect(done).toBe(false);
	b.q!.push(text("done"), result);
	expect((await turn).text).toBe("done");
});

const retry = (attempt: number) => sys({ subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 8000, error_status: null, error: "unknown" });

test("an API retry while a task runs keeps the turn open once the task ends, and a turn cut off by it fails", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	let done = false;
	const turn = b.send("build", () => {}).then((r) => ((done = true), r));
	await b.ready;
	// The turn's result, then a task notification wakes the model, whose requests keep failing while the task still runs.
	b.q!.push(started("t1"), result, retry(1), retry(2), notified("t1", "stopped"), sys({ subtype: "background_tasks_changed", tasks: [] }));
	await new Promise((r) => setTimeout(r, 80));
	expect(done).toBe(false);
	// The CLI gives up and goes idle without a reply: the turn failed, so it can be continued.
	b.q!.push(sys({ subtype: "session_state_changed", state: "idle" }));
	expect(await turn).toMatchObject({ stopReason: "error", error: "The API kept failing (unknown), so the turn was cut off." });
});

test("an API retry the model recovers from ends the turn normally", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	const turn = b.send("build", () => {});
	await b.ready;
	b.q!.push(started("t1"), result, retry(1), notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }), { type: "stream_event", parent_tool_use_id: null, session_id: "s", event: { type: "message_start", message: { id: "m2" } } }, text("back"));
	await tick();
	b.q!.push(sys({ subtype: "session_state_changed", state: "idle" }));
	expect(await turn).toMatchObject({ stopReason: "end_turn", text: "back" });
});

test("after idle, a trailing message doesn't keep a turn with a pending retry open", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	const turn = b.send("build", () => {});
	await b.ready;
	b.q!.push(started("t1"), result, retry(1), notified("t1", "stopped"), sys({ subtype: "background_tasks_changed", tasks: [] }));
	await tick();
	b.q!.push(sys({ subtype: "session_state_changed", state: "idle" }), sys({ subtype: "background_tasks_changed", tasks: [] }));
	expect(await turn).toMatchObject({ stopReason: "error" });
});

test("a subagent that recovers from its own retry doesn't fail the turn", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	const turn = b.send("build", () => {});
	await b.ready;
	const sub = { type: "stream_event", parent_tool_use_id: "tool-t1", session_id: "s", event: { type: "message_start", message: { id: "sub" } } };
	b.q!.push(started("t1", { task_type: "local_agent" }), result, retry(1), sub, notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }));
	expect(await turn).toMatchObject({ stopReason: "end_turn" });
});

test("the CLI's error message after its retries gave up fails the turn", async () => {
	const b = new Scripted({ taskSettleMs: 20 });
	const turn = b.send("build", () => {});
	await b.ready;
	const gaveUp = { type: "assistant", parent_tool_use_id: null, session_id: "s", error: "server_error", message: { id: "e", role: "assistant", content: [{ type: "text", text: "API Error" }], usage: {} } };
	b.q!.push(started("t1"), result, retry(1), notified("t1"), sys({ subtype: "background_tasks_changed", tasks: [] }), gaveUp, sys({ subtype: "session_state_changed", state: "idle" }));
	expect(await turn).toMatchObject({ stopReason: "error", error: "The API kept failing (server_error), so the turn was cut off." });
});

/** A session over fake backends, and its builder's backend. */
function newSession() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const fb = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(fb);
			return fb;
		},
		parseSpec: (spec) => ({ kind: spec.split(":")[0] as "claude", model: spec.split(":")[1]! }),
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
	});
	return { session, builder: created[0]! };
}

test("the session counts running background tasks, forwards stops and drops them when the turn ends", async () => {
	const { session, builder } = newSession();
	const stopped: string[] = [];
	(builder as unknown as { stopTask(id: string): Promise<void> }).stopTask = async (id) => void stopped.push(id);
	let finish!: () => void;
	builder.replies.push(async (_p, onEvent) => {
		onEvent({ type: "task", id: "t1", status: "running", description: "sleep" });
		await new Promise<void>((r) => (finish = r));
		return { text: "ok", stopReason: "end_turn" };
	});
	const chat = session.chat("builder", "go");
	await tick();
	expect(session.runningTasks).toBe(1);
	await session.stopTask("builder", "t1");
	expect(stopped).toEqual(["t1"]);
	await expect(session.stopTask("builder", "nope")).rejects.toThrow();
	finish();
	await chat;
	expect(session.runningTasks).toBe(0);
});

test("a detached task (agy's background command) stays counted after its turn ends until its own final event", async () => {
	const { session, builder } = newSession();
	let emit!: (e: AgentEvent) => void;
	builder.replies.push(async (_p, onEvent) => {
		emit = onEvent;
		onEvent({ type: "task", id: "d1", status: "running", description: "pnpm test", detached: true });
		onEvent({ type: "task", id: "t1", status: "running", description: "sleep" });
		return { text: "ok", stopReason: "end_turn" };
	});
	await session.chat("builder", "go");
	expect(session.runningTasks).toBe(1);
	emit({ type: "task", id: "d1", status: "completed", description: "pnpm test", detached: true });
	expect(session.runningTasks).toBe(0);
});

test("stopTask with a message stops the subagent first, then sends the message to the main agent behind a note", async () => {
	const { session, builder } = newSession();
	const stopped: string[] = [];
	(builder as unknown as { stopTask(id: string): Promise<void> }).stopTask = async (id) => {
		expect(builder.steered).toEqual([]);
		stopped.push(id);
	};
	let finish!: () => void;
	builder.replies.push(async (_p, onEvent) => {
		onEvent({ type: "task", id: "a1", status: "running", kind: "local_agent", description: "Explore auth flow" });
		await new Promise<void>((r) => (finish = r));
		return { text: "ok", stopReason: "end_turn" };
	});
	const users: { text?: string; source?: string }[] = [];
	session.subscribe((e) => void (e.type === "user" && users.push(e as { text?: string; source?: string })));
	const chat = session.chat("builder", "go");
	await tick();
	await session.stopTask("builder", "a1", "  look at the session tokens instead  ");
	expect(stopped).toEqual(["a1"]);
	expect(builder.steered).toHaveLength(1);
	expect(builder.steered[0]).toStartWith('[The user stopped your subagent "Explore auth flow"');
	expect(builder.steered[0]).toEndWith("\n\nlook at the session tokens instead");
	// The transcript shows the user's own words.
	expect(users.at(-1)).toMatchObject({ text: "look at the session tokens instead", source: "steer" });
	finish();
	await chat;
});

test("taskWaitMs stops tasks still running when it runs out and ends the turn", async () => {
	const b = new Scripted({ taskWaitMs: 30 });
	const events: AgentEvent[] = [];
	const turn = b.send("build", (e) => events.push(e));
	await b.ready;
	b.q!.push(text("starting"), started("t1"), started("t2"), result);
	const r = await turn;
	expect(r.stopReason).toBe("end_turn");
	expect(events.filter((e) => e.type === "task" && (e as { status: string }).status === "stopped")).toHaveLength(2);
});

test("a subagent task shows its type and its SubagentHandback report, never the SDK's delivered note", () => {
	const note = `This agent's report was delivered to you as a message from "ag1" (its SubagentHandback call). Read it there; it is not repeated here.`;
	const t = new TaskTracker(() => 0, () => "transcript", (id) => (id === "ag1" ? { type: "implementer", report: "Fixed it.\nDetails here." } : {}));
	// Resumed via SendMessage: started under the SendMessage call, then the note.
	expect(t.handle(started("ag1", { task_type: "local_agent", tool_use_id: "send-1" }))[0]).toMatchObject({ id: "ag1", subagentType: "implementer" });
	const done = t.handle(notified("ag1", "completed", { summary: note, tool_use_id: "send-1" }))[0];
	expect(done).toMatchObject({ id: "ag1", subagentType: "implementer", output: "Fixed it.\nDetails here.", description: "task ag1" });
	expect(done?.summary).toBeUndefined();
	// Only the notification (no task_started): the id stands in as description.
	expect(t.handle(notified("ag3", "completed", { summary: note }))[0]).toMatchObject({ id: "ag3", kind: "local_agent", description: "ag3" });
	t.handle(started("ag2", { task_type: "local_agent" }));
	const ev = t.handle(notified("ag2", "completed", { summary: note }))[0];
	expect(ev?.summary).toBeUndefined();
	expect(ev?.output).toBeUndefined();
	expect(ev?.subagentType).toBeUndefined();
});

test("a result for a stale task notification, with no uuids and no model output, does not end the turn", async () => {
	const b = new Scripted();
	const turn = b.send("build", () => {});
	await b.ready;
	// On resume the CLI answers a stale notification before the prompt; its result names no user message.
	const stale = { ...result, user_message_uuid: undefined };
	b.q!.push(notified("old", "stopped"), stale);
	await tick();
	b.q!.push(text("the reply"), result);
	const r = await turn;
	expect(r.text).toBe("the reply");
	expect(r.stopReason).toBe("end_turn");
});
