import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
const cssProxy = { default: new Proxy({}, { get: (_t, k) => String(k) }) };
mock.module("../src/suggestion.module.css", () => cssProxy);
type Start = { prompt?: string; loop?: boolean; draft?: string; onCreated?: () => void };
/** Each newSession request the card made: its folder and start; `sendOk` is what newSession returns. */
const calls: { cwd?: string; start: Start }[] = [];
let sendOk = true;
// mock.module is process-wide and leaks into later test files (feedback.test.ts imports openFolder), so stub
// every export another test's module graph might import, not just the ones suggestion.ts uses.
mock.module("../src/sidebar.ts", () => ({
	openFolder: () => undefined,
	newSession: (cwd: string, start: Start) => (calls.push({ cwd, start }), sendOk),
	newSessionHere: (start: Start) => (calls.push({ start }), sendOk),
}));
const { suggestionCard } = await import("../src/suggestion.ts");
const { store } = await import("@get-ouroboros/ouroboros-client");

afterAll(() => GlobalRegistrator.unregister());

function setup(opts: { accepted?: boolean; cwd?: string } = {}) {
	calls.length = 0;
	sendOk = true;
	let accepts = 0;
	const card = suggestionCard({ prompt: "do it", cwd: opts.cwd }, { accepted: opts.accepted, onAccept: () => accepts++ });
	const buttons = [...card.querySelectorAll("button")].filter((b) => b.textContent);
	const go = buttons.find((b) => b.textContent!.startsWith("Chat"))!;
	const create = buttons.find((b) => b.textContent!.startsWith("Create"))!;
	const started = card.querySelector<HTMLElement>(".suggestStarted")!;
	return { card, go, create, started, accepts: () => accepts };
}

describe("suggestionCard", () => {
	test("starts unmarked", () => {
		const { go, create, started } = setup();
		expect(started.hidden).toBe(true);
		expect(go.textContent).toBe("Chat in a new session");
		expect(create.textContent).toBe("Create");
	});

	test("an accepted card is marked and offers to start again", () => {
		const { go, create, started } = setup({ accepted: true });
		expect(started.hidden).toBe(false);
		expect(go.textContent).toBe("Chat in a new session again");
		expect(create.textContent).toBe("Create again");
		expect(go.disabled).toBe(false);
	});

	test("is marked only once the session is created", () => {
		const { go, started, accepts } = setup({ cwd: "/w/x" });
		go.click();
		expect(calls).toHaveLength(1);
		expect(calls[0]!.cwd).toBe("/w/x");
		expect(calls[0]!.start.prompt).toBe("do it");
		expect(started.hidden).toBe(true);
		expect(accepts()).toBe(0);
		calls[0]!.start.onCreated!();
		expect(started.hidden).toBe(false);
		expect(accepts()).toBe(1);
	});

	test("the prompt goes as a loop task when the Loop switch is on, the draft without one", () => {
		setup().go.click();
		expect(calls[0]!.start.loop).toBe(true);
		setup().create.click();
		expect(calls[0]!.start.loop).toBeUndefined();
	});

	test("the prompt goes as a plain message when the Loop switch is off or the session has no loop", () => {
		const prev = store.state;
		try {
			for (const state of [{ loopEnabled: false }, { features: { loop: false } }]) {
				store.state = state as unknown as typeof store.state;
				const { go } = setup();
				go.click();
				expect(calls[0]!.start.loop).toBe(false);
			}
		} finally {
			store.state = prev;
		}
	});

	test("a rejected request (onCreated never runs) leaves it unmarked", () => {
		const { create, started, accepts } = setup();
		create.click();
		expect(calls[0]!.start.draft).toBe("do it");
		expect(started.hidden).toBe(true);
		expect(accepts()).toBe(0);
	});

	test("a request that could not be sent does not disable the buttons", () => {
		const { go } = setup();
		sendOk = false;
		go.click();
		expect(go.disabled).toBe(false);
	});

	test("each start is recorded again, from either button", () => {
		const { go, create, accepts } = setup({ accepted: true });
		go.click();
		calls[0]!.start.onCreated!();
		// The double-click guard disables the buttons for a few seconds; past it they are re-enabled.
		for (const b of [go, create]) b.disabled = false;
		create.click();
		calls[1]!.start.onCreated!();
		expect(calls).toHaveLength(2);
		expect(accepts()).toBe(2);
	});
});
