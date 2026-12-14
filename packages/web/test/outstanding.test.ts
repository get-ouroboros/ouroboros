import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OutstandingQuestion } from "@get-ouroboros/ouroboros-protocol";

GlobalRegistrator.register();
const cssProxy = { default: new Proxy({}, { get: (_t, k) => String(k) }) };
mock.module("../src/outstanding.module.css", () => cssProxy);
mock.module("../src/transcript.module.css", () => cssProxy);
mock.module("../src/controls.module.css", () => cssProxy);
const { ANSWERS_HEAD, answersText, outstandingQuestions, resolveOutstandingBlock, withdrawOutstandingQuestion } = await import("../src/outstanding.ts");

afterAll(() => GlobalRegistrator.unregister());
beforeAll(() => {
	document.body.replaceChildren();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FOLD = 5;

function setup(qs: OutstandingQuestion[], opts: { id?: string | undefined; sendOk?: boolean; resolveOk?: boolean; connect?: boolean } = {}) {
	const calls = { sent: [] as string[], resolved: [] as boolean[], flashed: [] as string[] };
	const id = "id" in opts ? opts.id : "b1";
	const box = outstandingQuestions("builder", qs, id, {
		sendAnswers: (_r, t) => (calls.sent.push(t), opts.sendOk ?? true),
		resolve: (a) => (calls.resolved.push(a), opts.resolveOk ?? true),
		flash: (t) => calls.flashed.push(t),
		foldMs: FOLD,
	});
	if (opts.connect ?? true) document.body.append(box);
	return { box, calls };
}
const q = (id: string, extra: Partial<OutstandingQuestion> = {}): OutstandingQuestion => ({ id, question: `Q ${id}`, role: "builder", ...extra });
const rows = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>("[data-qid]")];
const gone = (box: HTMLElement) => rows(box).map((r) => r.className.includes("outGone"));
const click = (box: HTMLElement, row: number, label: string) => {
	const b = [...rows(box)[row]!.querySelectorAll("button")].find((x) => x.textContent === label);
	if (!b) throw new Error(`no button ${label}`);
	b.click();
};
const header = (box: HTMLElement) => box.querySelector("[aria-live]")!.textContent;

describe("answersText", () => {
	test("quotes each question and pluralises the head", () => {
		expect(answersText([{ question: "a\nb", answer: "x" }])).toBe(`${ANSWERS_HEAD}:\n\n> a\n> b\n\nx`);
		expect(answersText([{ question: "a", answer: "x" }, { question: "c", answer: "y" }])).toBe(`${ANSWERS_HEAD}s:\n\n> a\n\nx\n\n> c\n\ny`);
	});
});

describe("settling", () => {
	test("answered rows fold, then the combined answers are sent and the block resolved", async () => {
		const { box, calls } = setup([q("1", { options: ["A", "B"] }), q("2", { assumption: "assume" })]);
		expect(header(box)).toContain("2 need your input");
		click(box, 0, "B");
		click(box, 1, "assume");
		expect(calls.sent).toEqual([]);
		await wait(FOLD * 4);
		expect(gone(box)).toEqual([true, true]);
		expect(calls.sent).toEqual([answersText([{ question: "Q 1", answer: "B" }])]);
		expect(calls.resolved).toEqual([true]);
		expect(header(box)).toContain("All caught up");
	});

	test("everything kept resolves without a message", async () => {
		const { box, calls } = setup([q("1"), q("2", { assumption: "x" })]);
		click(box, 0, "Skip");
		click(box, 1, "x");
		await wait(FOLD * 4);
		expect(calls.sent).toEqual([]);
		expect(calls.resolved).toEqual([true]);
	});

	test("a block without an id resolves locally", async () => {
		const { box, calls } = setup([q("1")], { id: undefined });
		click(box, 0, "Skip");
		await wait(FOLD * 4);
		expect(calls.resolved).toEqual([]);
		expect(header(box)).toContain("Answered");
	});

	test("a failed send reopens the rows", async () => {
		const { box, calls } = setup([q("1", { options: ["A"] })], { sendOk: false });
		click(box, 0, "A");
		await wait(FOLD * 4);
		expect(calls.flashed).toEqual(["Can't send right now."]);
		expect(calls.resolved).toEqual([]);
		expect(gone(box)).toEqual([false]);
		expect(rows(box)[0]!.querySelectorAll("button").length).toBeGreaterThan(1);
		expect(header(box)).toContain("1 needs your input");
	});
});

describe("withdrawing", () => {
	test("all withdrawn makes no server call", async () => {
		const { box, calls } = setup([q("1"), q("2")]);
		withdrawOutstandingQuestion(box, "1");
		withdrawOutstandingQuestion(box, "2");
		await wait(FOLD * 4);
		expect(header(box)).toContain("Withdrawn");
		expect(calls.sent).toEqual([]);
		expect(calls.resolved).toEqual([]);
	});

	test("a withdrawn answer is dropped, before or after its row folds", async () => {
		const { box, calls } = setup([q("1", { options: ["A"] }), q("2", { options: ["B"] }), q("3", { options: ["C"] }), q("4")]);
		click(box, 0, "A");
		withdrawOutstandingQuestion(box, "1");
		click(box, 1, "B");
		await wait(FOLD * 4);
		withdrawOutstandingQuestion(box, "2");
		click(box, 2, "C");
		withdrawOutstandingQuestion(box, "4");
		await wait(FOLD * 4);
		expect(calls.sent).toEqual([answersText([{ question: "Q 3", answer: "C" }])]);
		expect(calls.resolved).toEqual([true]);
	});

	test("withdrawing every question after some folded shows Withdrawn", async () => {
		const { box, calls } = setup([q("1", { options: ["A"] }), q("2")]);
		click(box, 0, "A");
		await wait(FOLD * 4);
		withdrawOutstandingQuestion(box, "1");
		withdrawOutstandingQuestion(box, "2");
		await wait(FOLD * 4);
		expect(header(box)).toContain("Withdrawn");
		expect(calls.sent).toEqual([]);
		expect(calls.resolved).toEqual([]);
	});

	test("withdrawing a collapsed row opens no other", async () => {
		const { box } = setup([q("1"), q("2"), q("3"), q("4"), q("5")]);
		const open = () => rows(box).map((r) => r.querySelector("[class*=outItem]")!.className.includes("outOpen"));
		expect(open()).toEqual([true, true, true, false, false]);
		withdrawOutstandingQuestion(box, "4");
		expect(gone(box)).toEqual([false, false, false, true, false]);
		expect(open()).toEqual([true, true, true, false, false]);
		click(box, 0, "Skip");
		await wait(FOLD * 4);
		expect(open()).toEqual([true, true, true, false, true]);
	});

	test("replaying folds at once", () => {
		const { box } = setup([q("1"), q("2")]);
		withdrawOutstandingQuestion(box, "1", { replaying: true });
		expect(gone(box)).toEqual([true, false]);
	});
});

describe("guards", () => {
	test("dismissing stops pending folds", async () => {
		const { box, calls } = setup([q("1", { options: ["A"] })]);
		click(box, 0, "A");
		(box.querySelector("[class*=outDismiss]") as HTMLButtonElement).click();
		expect(calls.resolved).toEqual([false]);
		await wait(FOLD * 4);
		expect(calls.sent).toEqual([]);
		expect(calls.resolved).toEqual([false]);
		resolveOutstandingBlock(box, false);
		expect(header(box)).toContain("Dismissed");
	});

	test("a box that left the page sends nothing", async () => {
		const { box, calls } = setup([q("1", { options: ["A"] })]);
		click(box, 0, "A");
		box.remove();
		await wait(FOLD * 4);
		expect(calls.sent).toEqual([]);
		expect(calls.resolved).toEqual([]);
	});
});
