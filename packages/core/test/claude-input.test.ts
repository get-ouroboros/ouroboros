import { describe, expect, test } from "bun:test";
import { agentMessage, answerInput, InputStream, parseAgentResult, parseHandback, permissionRequest, parseQuestions, resultImages, subagentKind, taskNoteFor } from "../src/backends/claude.ts";

test("a turn is over only when every sent message is answered", () => {
	const input = new InputStream();
	const first = input.push("build");
	const steer = input.push("also tests", "next");
	// The result only answers the first message (the steer arrived too late to fold in).
	expect(input.answered([first], 1)).toBe(false);
	expect(input.ended).toBe(false);
	expect(input.answered([steer], 0)).toBe(true);
	expect(input.ended).toBe(false); // runQuery ends the stream when it leaves the turn
});

test("a steer folded into the running turn is answered by the same result", () => {
	const input = new InputStream();
	const first = input.push("build");
	const steer = input.push("also tests", "next");
	expect(input.answered([first, steer], 0)).toBe(true);
});

test("a steer reports delivery once the model consumes it, or non-delivery when the run ends first", () => {
	const input = new InputStream();
	const seen: [string, boolean][] = [];
	input.push("build");
	const a = input.push("also tests", "next", undefined, (d) => seen.push(["a", d]));
	input.push("and docs", "next", undefined, (d) => seen.push(["b", d]));
	input.consumed([a]);
	input.consumed([a]);
	expect(seen).toEqual([["a", true]]);
	input.end();
	expect(seen).toEqual([["a", true], ["b", false]]);
});

test("without uuids the queue count decides, and unread messages keep the turn open", async () => {
	const input = new InputStream();
	input.push("build");
	expect(input.answered(undefined, 1)).toBe(false);
	// Not yet read by the CLI: still pending even though it reports nothing queued.
	expect(input.answered(undefined, 0, true)).toBe(false);
	const it = input.messages();
	const m = await it.next();
	expect(m.value?.message.content).toBe("build");
	// A reply with no model output is not ours (e.g. a stale task notification's turn).
	expect(input.answered(undefined, 0, false)).toBe(false);
	expect(input.answered(undefined, 0, true)).toBe(true);
	// Once every prompt is answered, a later result (a background task's wake-up) answers too, output or not.
	expect(input.answered(undefined, 0, false)).toBe(true);
});

test("steer messages carry priority next", async () => {
	const input = new InputStream();
	input.push("steer", "next");
	const m = await input.messages().next();
	expect(m.value?.priority).toBe("next");
});

test("images become base64 image blocks before the text", async () => {
	const input = new InputStream();
	input.push("what is this?", undefined, [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
	const m = await input.messages().next();
	expect(m.value?.message.content).toEqual([
		{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
		{ type: "text", text: "what is this?" },
	]);
});

test("images in tool results are extracted", () => {
	const content = [{ type: "text", text: "shot" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } }];
	expect(resultImages(content)).toEqual([{ mimeType: "image/jpeg", data: "/9j/" }]);
	expect(resultImages("text")).toEqual([]);
});

const askInput = {
	questions: [
		{ question: "Which db?", header: "DB", multiSelect: false, options: [{ label: "Postgres", description: "SQL" }, { label: "Redis", description: "KV" }] },
		{ question: "Which extras?", header: "Extras", multiSelect: true, options: [{ label: "Auth", description: "" }, { label: "Other", description: "dup" }] },
	],
};

test("AskUserQuestion options get one Other entry for a free-text description", () => {
	const qs = parseQuestions(askInput);
	expect(qs[0]!.options.map((o) => o.label)).toEqual(["Postgres", "Redis", "Other"]);
	expect(qs[1]!.options.map((o) => o.label)).toEqual(["Auth", "Other"]);
	expect(qs[1]!.multiSelect).toBe(true);
});

test("choosing Other sends the typed description as the answer", () => {
	const qs = parseQuestions(askInput);
	const out = answerInput(askInput, qs, [
		{ selected: ["Other"], other: "  SQLite, embedded  " },
		{ selected: ["Auth", "Other"], other: "rate limiting" },
	]);
	expect(out.answers).toEqual({ "Which db?": "SQLite, embedded", "Which extras?": "Auth, rate limiting" });
	expect(out.questions).toBe(askInput.questions);
});

test("plain picks, empty Other and unanswered questions", () => {
	const qs = parseQuestions(askInput);
	expect(answerInput(askInput, qs, [{ selected: ["Redis"] }, { selected: ["Other"], other: " " }]).answers).toEqual({
		"Which db?": "Redis",
		"Which extras?": "[No preference]",
	});
	expect(answerInput(askInput, qs, [{ selected: [], other: "MySQL" }]).answers).toEqual({ "Which db?": "MySQL", "Which extras?": "[No preference]" });
});

const PLACEHOLDER = `This agent's report was delivered to you as a message from "a8b23ae2a25fdf42e" (its SubagentHandback call). Read it there; it is not repeated here.

agentId: a8b23ae2a25fdf42e (use SendMessage with to: '...', summary: '...' to continue this agent)
<usage>subagent_tokens: 34559
tool_uses: 4
duration_ms: 38205</usage>`;

test("an Agent result that points at a hand-back has no report of its own", () => {
	expect(parseAgentResult(PLACEHOLDER)).toEqual({ report: "", agentId: "a8b23ae2a25fdf42e", delivered: true });
});

test("a background Agent launch notice is not a report", () => {
	const text = `Async agent launched successfully. (This tool result is internal metadata \u2014 never quote or paste any part of it, including the agentId below, into a user-facing reply.)
agentId: ac39d0c2351026972 (use SendMessage with to: 'ac39d0c2351026972' to continue this agent)

The agent is working in the background. You will be notified automatically when it completes.
output_file: /private/tmp/claude-501/x/tasks/ac39d0c2351026972.output`;
	expect(parseAgentResult(text)).toEqual({ report: "", agentId: "ac39d0c2351026972", delivered: false, launched: true });
});

test("a notice that a subagent waits at a permission prompt is not a report", () => {
	const text = `The agent has not finished. It is waiting for the user to answer a permission request that is shown in the chat. What needs the permission has not run.

agentId: abc (use SendMessage with to: 'abc' to continue this agent)`;
	expect(parseAgentResult(text)).toEqual({ report: "", agentId: "abc", delivered: false, launched: true });
});

test("an Agent result with an inline report drops the footer", () => {
	const r = parseAgentResult("Done: changed foo.ts\n\nagentId: abc (use SendMessage ...)\n<usage>total_tokens: 1</usage>");
	expect(r).toEqual({ report: "Done: changed foo.ts", agentId: "abc", delivered: false });
});

test("an injected hand-back yields the de-indented report", () => {
	const msg = `<agent-message from="a8b23ae2a25fdf42e">
[Subagent hand-back] The implementer subagent finished. The report follows:

    ## Changes
    - edited src/a.ts
      - nested
</agent-message>`;
	expect(parseHandback(msg)).toEqual({ agentId: "a8b23ae2a25fdf42e", report: "## Changes\n- edited src/a.ts\n  - nested" });
	expect(parseHandback("<system-reminder>unrelated</system-reminder>")).toBeUndefined();
});

test("a SendMessage call yields its recipient and message; other tools none", () => {
	expect(agentMessage("SendMessage", { to: "a8b23", message: "  ## Next\n- fix tests  " })).toEqual({ to: "a8b23", text: "## Next\n- fix tests" });
	expect(agentMessage("SendMessage", { message: "hi" })).toEqual({ to: "agent", text: "hi" });
	expect(agentMessage("Agent", { prompt: "x" })).toBeUndefined();
});

test("taskNote: undefined keeps the default, a string replaces it, false drops it", () => {
	const builder = taskNoteFor({ readOnly: false });
	expect(builder).toContain("task");
	expect(taskNoteFor({ readOnly: true })).toBe("");
	expect(taskNoteFor({ readOnly: false, taskNote: "Note. " })).toBe("Note. ");
	expect(taskNoteFor({ readOnly: true, taskNote: "Note. " })).toBe("Note. ");
	expect(taskNoteFor({ readOnly: false, taskNote: false })).toBe("");
});

test("taskNoteFor is part of the package's public API", async () => {
	expect((await import("../src/index.ts")).taskNoteFor).toBe(taskNoteFor);
});

describe("permissionRequest", () => {
	test("keeps the whole command as detail and names the subagent", () => {
		const command = `bun run build && ${"x".repeat(200)}`;
		const req = permissionRequest("Bash", { command, description: "build" }, "a1", new Map([["a1", "validator"]]));
		expect(req.tool).toBe("Bash");
		expect(req.detail).toBe(command);
		expect(req.summary.length).toBeLessThan(command.length);
		expect(req.agent).toEqual({ id: "a1", type: "validator" });
	});

	test("omits detail when the summary is all of it, and agent for the root", () => {
		const req = permissionRequest("Bash", { command: "ls" }, undefined, new Map());
		expect(req.detail).toBeUndefined();
		expect(req.agent).toBeUndefined();
	});

	test("an unknown subagent has only its id", () => {
		expect(permissionRequest("Bash", { command: "ls" }, "a2", new Map()).agent).toEqual({ id: "a2" });
	});
});

test("an Agent or Task call reports its subagent type, general-purpose when unnamed; other tools none", () => {
	expect(subagentKind("Agent", { subagent_type: "implementer" })).toBe("implementer");
	expect(subagentKind("Task", {})).toBe("general-purpose");
	expect(subagentKind("Bash", { subagent_type: "x" })).toBeUndefined();
});

test("a steer can be withdrawn before the query reads it, or through the query once it has", async () => {
	const input = new InputStream();
	const seen: boolean[] = [];
	const first = input.push("build");
	const a = input.push("oops", "next", undefined, (d) => seen.push(d));
	// Still in the local queue: dropped without asking the query.
	expect(await input.cancel(a)).toBe(true);
	expect(seen).toEqual([false]);
	expect((await input.messages().next()).value?.message.content).toBe("build");
	expect(input.answered([first], 0)).toBe(true);

	// Read by the query but not consumed: the query's cancelAsyncMessage decides.
	const b = input.push("again", "next", undefined, (d) => seen.push(d));
	await input.messages().next();
	expect(await input.cancel(b, async () => false)).toBe(false);
	expect(await input.cancel(b)).toBe(false);
	expect(input.hasPending()).toBe(true);
	expect(await input.cancel(b, async () => true)).toBe(true);
	expect(seen).toEqual([false, false]);
	expect(input.hasPending()).toBe(false);

	// Consumed while the cancel request was in flight: too late.
	const c = input.push("late", "next", undefined, (d) => seen.push(d));
	await input.messages().next();
	expect(await input.cancel(c, async () => (input.consumed([c]), true))).toBe(false);
	expect(seen).toEqual([false, false, true]);
});
