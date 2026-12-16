import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
const proxy = (): { default: object } => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) });
mock.module("../src/transcript.module.css", proxy);
mock.module("../src/messageRail.module.css", proxy);
const { findMarkers, fitStack, initMessageRail } = await import("../src/messageRail.ts");

afterAll(() => GlobalRegistrator.unregister());

/** happy-dom has no layout: run `fn` as if every element were rendered. */
function withLayout<T>(fn: () => T): T {
	const orig = HTMLElement.prototype.getClientRects;
	HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
	try {
		return fn();
	} finally {
		HTMLElement.prototype.getClientRects = orig;
	}
}

describe("findMarkers", () => {
	test("finds user and agent messages, skipping queued ones", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="userWrap"><div class="user">hello   there</div><span class="time">03:47 PM</span></div>
			<div class="turn"><div class="tool">x</div><div class="prose">${"a".repeat(100)}</div></div>
			<div class="turn"><div class="tool">only tools</div></div>
			<div class="userWrap" data-queued>pending</div>`;
		document.body.append(log);
		const m = withLayout(() => findMarkers(log));
		expect(m.map((x) => x.kind)).toEqual(["user", "agent"]);
		expect(m[0]?.label).toBe("You: hello there");
		expect(m[1]?.label).toBe(`Agent: ${"a".repeat(80)}…`);
	});
});

describe("findMarkers in a turn", () => {
	test("a message sent into a running turn, and the reply after it, are markers of their own", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="userWrap" data-source="chat"><div class="user">build it</div><div class="msgActions">03:47 PM</div></div>
			<div class="turn">
				<div class="prose">first</div><div class="tool">t</div><div class="prose">still first</div>
				<div class="userWrap" data-source="steer"><div class="user">also this</div></div>
				<div class="tool">t</div><div class="prose">second</div>
				<div class="userWrap" data-source="steer" data-queued><div class="user">later</div></div>
			</div>`;
		const m = withLayout(() => findMarkers(log, "Builder"));
		expect(m.map((x) => x.label)).toEqual(["You: build it", "Builder: first", "You: also this", "Builder: second"]);
	});

	test("labels the reviewer's messages by their source and agent", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="userWrap" data-source="review"><div class="user">check the API</div></div>
			<div class="turn"><div class="prose">Correctness: none</div></div>
			<div class="userWrap" data-source="question"><div class="user">Yes</div></div>`;
		const m = withLayout(() => findMarkers(log, "Simplifier"));
		expect(m.map((x) => x.label)).toEqual(["Your review request: check the API", "Simplifier: Correctness: none", "Your answers: Yes"]);
	});

	test("a delivered after-turn steer and an attachment-only message are labelled without their time or status", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="userWrap" data-source="steer"><div class="afterRow"><div class="user">fix it</div></div><div data-steer-status>Delivered</div><span class="time">03:47 PM</span></div>
			<div class="userWrap" data-source="chat"><div class="userFiles">notes.txt</div><span class="time">03:48 PM</span></div>
			<div class="userWrap" data-source="chat"><div class="userImages"><img></div><span class="time">03:49 PM</span></div>`;
		const m = withLayout(() => findMarkers(log));
		expect(m.map((x) => x.label)).toEqual(["You: fix it", "You: notes.txt", "You: attachment"]);
	});
});

describe("findMarkers for loop rounds", () => {
	test("a turn the loop started under a round divider, with no message shown, is marked on the divider", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="phase">Review 1/10</div>
			<div class="turn"><div class="tool">t</div><div class="prose">Simplify the parser</div></div>
			<div class="phase">Apply 1/10</div>
			<div class="phase">Review 2/10</div>
			<div class="turn"><div class="prose">No suggestions</div></div>
			<div class="phase end">Loop finished: done (2 rounds)</div>`;
		const m = withLayout(() => findMarkers(log, "Simplifier"));
		expect(m.map((x) => [x.kind, x.label])).toEqual([
			["round", "Review 1/10"],
			["agent", "Simplifier: Simplify the parser"],
			["round", "Review 2/10"],
			["agent", "Simplifier: No suggestions"],
		]);
		expect(m[2]?.target.textContent).toBe("Review 2/10");
	});

	test("a turn after the loop finished, or after a wakeup or peer message, gets no round marker", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="phase">Waiting for the builder's scheduled wakeup</div>
			<div class="wakeupNote msg">Scheduled wakeup</div>
			<div class="turn"><div class="prose">Woke up</div></div>
			<div class="phase">Done: simplifier had no suggestions</div>
			<div class="phase end">Loop finished: done (1 round)</div>
			<div class="info">Continuing</div>
			<div class="turn"><div class="prose">Continued</div></div>
			<div class="wakeupNote peerNote msg">Message from peer</div>
			<div class="turn"><div class="prose">Replied</div></div>`;
		const m = withLayout(() => findMarkers(log, "Builder"));
		expect(m.map((x) => x.kind)).toEqual(["agent", "agent", "agent"]);
	});

	test("a round started by a message shown gets no round marker", () => {
		const log = document.createElement("div");
		log.innerHTML = `
			<div class="userWrap" data-source="chat"><div class="user">build it</div></div>
			<div class="phase">Build</div>
			<div class="turn"><div class="prose">Done</div></div>
			<div class="turn"><div class="prose">Unprompted</div></div>`;
		const m = withLayout(() => findMarkers(log, "Builder"));
		expect(m.map((x) => x.kind)).toEqual(["user", "agent", "agent"]);
	});
});

describe("fitStack", () => {
	const sz = { bar: 2, gap: 3, minBar: 1, minGap: 1 };
	test("keeps the preferred sizes when they fit", () => {
		expect(fitStack(1, 5, sz)).toEqual({ bar: 2, gap: 3 });
		expect(fitStack(10, 100, sz)).toEqual({ bar: 2, gap: 3 });
		expect(fitStack(10, 47, sz)).toEqual({ bar: 2, gap: 3 });
	});
	test("shrinks the gap first, then the bars", () => {
		expect(fitStack(10, 40, sz)).toEqual({ bar: 2, gap: 2 });
		expect(fitStack(10, 29, sz)).toEqual({ bar: 2, gap: 1 });
		expect(fitStack(10, 19, sz)).toEqual({ bar: 1, gap: 1 });
	});
	test("never goes below the minimums", () => {
		expect(fitStack(100, 50, sz)).toEqual({ bar: 1, gap: 1 });
	});
});

/** Let the observers fire and the rail lay out (it does so on an animation frame). */
const settle = () => new Promise((r) => setTimeout(r, 40));

/** A log with `html` in it and its rail, laid out. */
async function setup(html: string) {
	const wrap = document.createElement("div");
	const log = document.createElement("div");
	log.innerHTML = html;
	wrap.append(log);
	document.body.append(wrap);
	let jumps = 0;
	const rail = initMessageRail(log, { agentName: () => "Builder", onJump: () => jumps++ });
	await settle();
	const group = rail.querySelector<HTMLElement>(".group")!;
	const bars = () => [...group.querySelectorAll<HTMLButtonElement>("button")];
	return { log, rail, group, bars, jumps: () => jumps };
}
const two = `<div class="userWrap"><div class="user">hi</div></div><div class="turn"><div class="prose">hello</div></div>`;

describe("initMessageRail", () => {
	const orig = HTMLElement.prototype.getClientRects;
	beforeAll(() => {
		HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
	});
	afterAll(() => {
		HTMLElement.prototype.getClientRects = orig;
	});
	afterEach(() => document.body.replaceChildren());

	test("goes right after the log, and shows from two messages on", async () => {
		const { log, rail, bars } = await setup(`<div class="userWrap"><div class="user">hi</div></div>`);
		expect(log.nextElementSibling).toBe(rail);
		expect(rail.hidden).toBe(true);
		log.insertAdjacentHTML("beforeend", `<div class="turn"><div class="prose">hello</div></div>`);
		await settle();
		expect(rail.hidden).toBe(false);
		expect(bars().map((b) => b.title)).toEqual(["You: hi", "Builder: hello"]);
	});

	test("hides while a subagent's window replaces the transcript, dropping any hover", async () => {
		const { log, rail, group, bars } = await setup(two);
		group.dispatchEvent(new PointerEvent("pointermove", { clientY: 0 }));
		expect(group.classList.contains("open")).toBe(true);
		expect(group.title).toBe("You: hi");
		log.dataset.view = "subagent";
		await settle();
		expect(rail.hidden).toBe(true);
		expect(group.classList.contains("open")).toBe(false);
		expect(bars().some((b) => b.classList.contains("hover"))).toBe(false);
		expect(group.title).toBe("");
	});

	test("keeps the tooltip in step with the hovered message's text", async () => {
		const { log, group, bars } = await setup(`<div class="turn"><div class="prose">a</div></div>${two}`);
		group.dispatchEvent(new PointerEvent("pointermove", { clientY: 0 }));
		const first = bars()[0]!;
		expect(group.title).toBe(first.title);
		log.querySelector(".prose")!.replaceChildren("a longer reply");
		await settle();
		expect(group.title).toBe("Builder: a longer reply");
	});

	test("a bar jumps to its message after calling onJump", async () => {
		const { log, bars, jumps } = await setup(two);
		const calls: ScrollToOptions[] = [];
		log.scrollTo = ((o: ScrollToOptions) => calls.push(o)) as typeof log.scrollTo;
		bars()[1]!.click();
		expect(jumps()).toBe(1);
		expect(calls).toHaveLength(1);
	});

	test("wheel over the stack scrolls the log", async () => {
		const { log, group } = await setup(two);
		const calls: ScrollToOptions[] = [];
		log.scrollBy = ((o: ScrollToOptions) => calls.push(o)) as typeof log.scrollBy;
		group.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, cancelable: true }));
		expect(calls).toEqual([{ top: 120, left: 0 }]);
	});
});
