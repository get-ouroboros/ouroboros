import { expect, test } from "bun:test";
import { answerInput, InputStream, parseQuestions, resultImages } from "../src/backends/claude.ts";

test("a turn is over only when every sent message is answered", () => {
	const input = new InputStream();
	const first = input.push("build");
	const steer = input.push("also tests", "next");
	// The result only answers the first message (the steer arrived too late to fold in).
	expect(input.answered([first], 1)).toBe(false);
	expect(input.ended).toBe(false);
	expect(input.answered([steer], 0)).toBe(true);
	expect(input.ended).toBe(true);
});

test("a steer folded into the running turn is answered by the same result", () => {
	const input = new InputStream();
	const first = input.push("build");
	const steer = input.push("also tests", "next");
	expect(input.answered([first, steer], 0)).toBe(true);
});

test("without uuids the queue count decides, and unread messages keep the turn open", async () => {
	const input = new InputStream();
	input.push("build");
	expect(input.answered(undefined, 1)).toBe(false);
	// Not yet read by the CLI: still pending even though it reports nothing queued.
	expect(input.answered(undefined, 0)).toBe(false);
	const it = input.messages();
	const m = await it.next();
	expect(m.value?.message.content).toBe("build");
	expect(input.answered(undefined, 0)).toBe(true);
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
