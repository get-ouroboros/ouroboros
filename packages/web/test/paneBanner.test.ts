import { beforeEach, describe, expect, test } from "bun:test";
import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { bannerAlone, clearLog, paneLogChanged, registerPaneLog, setPaneBanner } from "../src/paneBanner.ts";

/** Just enough of an element for the banner bookkeeping. */
class FakeEl {
	children: FakeEl[] = [];
	parentElement: FakeEl | null = null;
	scrollTop = 0;
	scrollHeight = 1000;
	textContent = "msg";
	get firstElementChild() {
		return this.children[0] ?? null;
	}
	prepend(n: FakeEl) {
		n.remove();
		n.parentElement = this;
		this.children.unshift(n);
	}
	append(n: FakeEl) {
		n.remove();
		n.parentElement = this;
		this.children.push(n);
	}
	remove() {
		this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1);
		this.parentElement = null;
	}
	replaceChildren() {
		for (const c of this.children.slice()) c.remove();
	}
}
const make = () => new FakeEl() as unknown as HTMLElement & FakeEl;

/** A pane as panes.ts registers it; the log's mutation observer calls paneLogChanged. */
function pane(role: Role, stick = true) {
	const log = make();
	const state = { log, stick };
	registerPaneLog(role, state);
	return { log, state, observed: () => paneLogChanged(role) };
}

const ROLES = ["builder", "planner", "tester", "reviewer", "fixer", "implementer", "simplifier"] as Role[];
beforeEach(() => {
	for (const r of ROLES) setPaneBanner(r, undefined);
});

describe("setPaneBanner", () => {
	test("an empty box beside the banner (a hidden message) still counts as alone", () => {
		const { log } = pane("builder");
		setPaneBanner("builder", make());
		const box = make();
		box.textContent = "";
		log.append(box);
		expect(bannerAlone("builder")).toBe(true);
	});

	test("clearing a log where the banner is already alone (a reconnect) keeps the user's position", () => {
		const { log, state, observed } = pane("builder");
		const banner = make();
		setPaneBanner("builder", banner);
		expect(log.firstElementChild).toBe(banner);
		expect(bannerAlone("builder")).toBe(true);
		log.scrollTop = 500;
		clearLog("builder", log); // clearPane
		observed();
		expect(log.children).toEqual([banner]);
		expect(log.scrollTop).toBe(500);
		expect(state.stick).toBe(true);
	});

	test("a banner taken out of the log is put back first and shown from the top", () => {
		const { log, observed } = pane("builder");
		const banner = make();
		setPaneBanner("builder", banner);
		log.scrollTop = 500;
		log.replaceChildren();
		observed();
		expect(log.children).toEqual([banner]);
		expect(log.scrollTop).toBe(0);
	});

	test("clear then a replay-like append ends pinned to the bottom with the banner first", () => {
		const { log, state, observed } = pane("planner");
		const banner = make();
		setPaneBanner("planner", banner);
		clearLog("planner", log);
		const msg = make();
		log.append(msg); // the replay appends before the observer runs
		observed();
		expect(log.children).toEqual([banner, msg]);
		expect(bannerAlone("planner")).toBe(false);
		expect(log.scrollTop).toBe(1000);
		expect(state.stick).toBe(true);
	});

	test("removing the banner while it is alone leaves stick alone (true) and the log empty", () => {
		const { log, state, observed } = pane("tester" as Role);
		setPaneBanner("tester" as Role, make());
		expect(bannerAlone("tester" as Role)).toBe(true);
		setPaneBanner("tester" as Role, undefined);
		observed();
		expect(log.children).toHaveLength(0);
		expect(bannerAlone("tester" as Role)).toBe(false);
		expect(state.stick).toBe(true);
	});

	test("a pane scrolled up that is emptied down to the banner follows what comes next (rewind of the first message)", () => {
		const { log, state, observed } = pane("reviewer" as Role, false);
		const banner = make();
		setPaneBanner("reviewer" as Role, banner);
		log.append(make());
		state.stick = false; // the user scrolled up
		observed();
		expect(log.scrollTop).toBe(0); // stick false: not pinned
		log.children[1].remove();
		observed();
		expect(state.stick).toBe(true);
		log.append(make());
		observed();
		expect(log.scrollTop).toBe(1000);
	});

	test("without a banner nothing is written to the scroll position", () => {
		const a = pane("fixer" as Role);
		a.log.append(make());
		a.observed();
		expect(a.log.scrollTop).toBe(0); // no banner: nothing is written
		const b = pane("implementer" as Role, false);
		b.log.append(make());
		b.observed();
		expect(b.log.scrollTop).toBe(0);
	});

	test("a banner set before the pane exists is applied when it is created", () => {
		const banner = make();
		setPaneBanner("simplifier", banner);
		const { log } = pane("simplifier");
		expect(log.firstElementChild).toBe(banner);
	});

	test("replacing swaps it", () => {
		const { log } = pane("reviewer" as Role);
		const a = make();
		const b = make();
		setPaneBanner("reviewer" as Role, a);
		setPaneBanner("reviewer" as Role, b);
		expect(log.children).toEqual([b]);
	});

	test("an element set for a second role moves there and cannot be stolen back", () => {
		const one = pane("implementer" as Role);
		const two = pane("fixer" as Role);
		const banner = make();
		setPaneBanner("implementer" as Role, banner);
		setPaneBanner("fixer" as Role, banner);
		one.observed();
		two.observed();
		expect(two.log.children).toEqual([banner]);
		expect(one.log.children).toHaveLength(0);
	});

	test("a change while alone does not snap a user scrolled inside the banner back to the top", () => {
		const { log, observed } = pane("builder");
		setPaneBanner("builder", make());
		log.scrollTop = 300;
		const box = make();
		box.textContent = "";
		log.append(box);
		observed();
		expect(log.scrollTop).toBe(300);
	});

	test("moving the banner to a role with no pane yet takes it out of the old log", () => {
		const { log } = pane("builder");
		const banner = make();
		setPaneBanner("builder", banner);
		setPaneBanner("simplifier", banner);
		expect(log.children).toHaveLength(0);
		const later = pane("simplifier");
		expect(later.log.children).toEqual([banner]);
	});

	test("clearLog keeps the banner attached and empties the rest", () => {
		const { log, observed } = pane("builder");
		const banner = make();
		setPaneBanner("builder", banner);
		log.append(make());
		log.append(make());
		log.append(make());
		observed();
		log.scrollTop = 500;
		clearLog("builder", log);
		expect(log.children).toEqual([banner]);
		expect(banner.parentElement).toBe(log);
		observed();
		expect(log.scrollTop).toBe(0);
	});

	test("a reply streamed into an empty turn box does not leave a stale alone flag for the next clear", () => {
		const { log, observed } = pane("builder");
		setPaneBanner("builder", make());
		const box = make();
		box.textContent = "";
		log.append(box); // a hidden message's turn-start
		observed();
		expect(bannerAlone("builder")).toBe(true);
		const reply = make();
		reply.parentElement = box;
		box.children.push(reply); // streamed inside the box: no change of the log's own children
		log.scrollTop = 500;
		clearLog("builder", log);
		observed();
		expect(log.scrollTop).toBe(0);
	});
});
