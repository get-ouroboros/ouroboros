import { beforeEach, describe, expect, test } from "bun:test";
import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { appendToLog, firstQueued, lastAboveQueued, setQueued } from "../src/logFoot.ts";
import { paneLogChanged, registerPaneLog, setPaneBanner, setPaneFoot } from "../src/paneBanner.ts";
import { paneCutoffChanged, registerCutoffPane, setPaneCutoff } from "../src/paneCutoff.ts";

/** Just enough of an element for the cutoff and foot bookkeeping. */
class FakeEl {
	children: FakeEl[] = [];
	parentElement: FakeEl | null = null;
	dataset: Record<string, string> = {};
	hidden = false;
	inert = false;
	scrollTop = 0;
	scrollHeight = 100;
	textContent = "x";
	displayNone = false;
	style = {
		setProperty: (_k: string, v: string) => (this.displayNone = v === "none"),
		removeProperty: () => (this.displayNone = false),
	};
	constructor(public name = "") {}
	/** A fake named "summary" stands for a <summary>. */
	get tagName() {
		return this.name.toUpperCase();
	}
	get firstElementChild() {
		return this.children[0] ?? null;
	}
	get lastElementChild() {
		return this.children.at(-1) ?? null;
	}
	get previousElementSibling() {
		const i = this.parentElement?.children.indexOf(this) ?? -1;
		return i > 0 ? this.parentElement!.children[i - 1]! : null;
	}
	get nextElementSibling() {
		const i = this.parentElement?.children.indexOf(this) ?? -1;
		return i >= 0 ? (this.parentElement!.children[i + 1] ?? null) : null;
	}
	contains(n: FakeEl): boolean {
		for (let x: FakeEl | null = n; x; x = x.parentElement) if (x === this) return true;
		return false;
	}
	append(...ns: FakeEl[]) {
		for (const n of ns) {
			n.remove();
			n.parentElement = this;
			this.children.push(n);
		}
	}
	prepend(n: FakeEl) {
		n.remove();
		n.parentElement = this;
		this.children.unshift(n);
	}
	before(...ns: FakeEl[]) {
		const p = this.parentElement!;
		for (const n of ns) {
			n.remove();
			n.parentElement = p;
			p.children.splice(p.children.indexOf(this), 0, n);
		}
	}
	remove() {
		this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1);
		this.parentElement = null;
	}
}
type El = HTMLElement & FakeEl;
const make = (name = "") => new FakeEl(name) as unknown as El;
const names = (log: El) => log.children.map((c) => c.name);

const ROLES = ["builder", "tester"] as Role[];
/** A pane with a log; `calls` maps tool call ids to the element standing for them. */
function pane(role: Role) {
	const log = make("log");
	const calls = new Map<string, El>();
	registerPaneLog(role, { log, stick: true });
	registerCutoffPane(role, { log, anchor: (id) => calls.get(id) });
	return { log, calls, observed: () => (paneLogChanged(role), paneCutoffChanged(role)) };
}
beforeEach(() => {
	for (const r of ROLES) {
		setPaneCutoff(r, undefined);
		setPaneFoot(r, undefined);
		setPaneBanner(r, undefined);
	}
});

describe("setPaneCutoff", () => {
	test("hides entries before the call's entry, with a placeholder, and restores them", () => {
		const { log, calls } = pane("tester");
		const [a, b, c, d] = ["a", "b", "c", "d"].map(make) as El[];
		log.append(a, b, c, d);
		calls.set("t1", c);
		const ph = make("ph");
		setPaneCutoff("tester", { before: "t1", placeholder: () => ph });
		expect(names(log)).toEqual(["ph", "a", "b", "c", "d"]);
		expect([a, b, c, d].map((n) => n.hidden && n.inert && n.displayNone)).toEqual([true, true, false, false]);
		expect(a.dataset.cutoff).toBe("");
		setPaneCutoff("tester", undefined);
		expect([a, b, c, d].map((n) => n.hidden || n.inert || n.displayNone)).toEqual([false, false, false, false]);
		expect(names(log)).toEqual(["a", "b", "c", "d"]);
	});

	test("hides nothing while the call is not in the log, then applies when it appears", () => {
		const { log, calls, observed } = pane("tester");
		const a = make("a");
		log.append(a);
		setPaneCutoff("tester", { before: "t1", placeholder: () => make("ph") });
		expect(a.hidden).toBe(false);
		expect(names(log)).toEqual(["a"]);
		const row = make("turn");
		log.append(row);
		calls.set("t1", row);
		observed();
		expect(a.hidden).toBe(true);
		expect(names(log)).toEqual(["ph", "a", "turn"]);
	});

	test("hides earlier siblings inside the holding entry too, and keeps the banner", () => {
		const { log, calls } = pane("tester");
		const banner = make("banner");
		setPaneBanner("tester", banner);
		const old = make("old");
		const turn = make("turn");
		const text = make("text");
		const row = make("row");
		turn.append(text, row);
		log.append(old, turn);
		calls.set("t1", row);
		setPaneCutoff("tester", { before: "t1", placeholder: () => make("ph") });
		expect([old.hidden, text.hidden, turn.hidden, row.hidden, banner.hidden]).toEqual([true, true, false, false, false]);
		expect(names(log)).toEqual(["banner", "ph", "old", "turn"]);
	});

	test("keeps a tool group's summary and puts the placeholder before the first turn when only its start is hidden", () => {
		const { log, calls } = pane("tester");
		const turn = make("turn");
		const text = make("text");
		const group = make("group");
		const summary = make("summary");
		const list = make("list");
		const [r1, r2] = ["r1", "r2"].map(make) as El[];
		list.append(r1, r2);
		group.append(summary, list);
		turn.append(text, group);
		log.append(turn);
		calls.set("t2", r2);
		setPaneCutoff("tester", { before: "t2", placeholder: () => make("ph") });
		expect([text.hidden, summary.hidden, r1.hidden, r2.hidden, group.hidden]).toEqual([true, false, true, false, false]);
		expect(names(log)).toEqual(["ph", "turn"]);
	});

	test("re-applies after a rebuild and reuses the placeholder", () => {
		const { log, calls, observed } = pane("tester");
		let built = 0;
		setPaneCutoff("tester", { before: "t1", placeholder: () => (built++, make("ph")) });
		const rebuild = () => {
			for (const c of log.children.slice()) c.remove();
			calls.clear();
			const x = make("x");
			const t = make("t");
			log.append(x, t);
			calls.set("t1", t);
			observed();
			return x;
		};
		expect(rebuild().hidden).toBe(true);
		expect(rebuild().hidden).toBe(true);
		expect(built).toBe(1);
		expect(names(log)).toEqual(["ph", "x", "t"]);
	});

	test("leaves entries that were hidden already alone when cleared", () => {
		const { log, calls } = pane("tester");
		const a = make("a");
		a.hidden = true;
		const b = make("b");
		const c = make("c");
		log.append(a, b, c);
		calls.set("t1", c);
		setPaneCutoff("tester", { before: "t1", placeholder: () => make("ph") });
		setPaneCutoff("tester", undefined);
		expect(a.hidden).toBe(true);
		expect(b.hidden).toBe(false);
	});

	test("a cutoff set before the pane exists applies when it registers", () => {
		setPaneCutoff("builder", { before: "t1", placeholder: () => make("ph") });
		const { log, calls } = pane("builder");
		const a = make("a");
		const t = make("t");
		log.append(a, t);
		calls.set("t1", t);
		paneCutoffChanged("builder");
		expect(a.hidden).toBe(true);
	});
});

describe("setPaneCutoff all", () => {
	test("hides every entry, keeps banner, foot and queued steers, and restores on clear", () => {
		const { log } = pane("tester");
		const banner = make("banner");
		setPaneBanner("tester", banner);
		const [a, b] = ["a", "b"].map(make) as El[];
		log.append(a, b);
		const foot = make("foot");
		setPaneFoot("tester", foot);
		const q = make("q");
		setQueued(q, true);
		log.append(q);
		const ph = make("ph");
		setPaneCutoff("tester", { all: true, placeholder: () => ph });
		expect(names(log)).toEqual(["banner", "ph", "a", "b", "foot", "q"]);
		expect([banner, a, b, foot, q, ph].map((n) => n.hidden && n.inert && n.displayNone)).toEqual([false, true, true, false, false, false]);
		expect(a.dataset.cutoff).toBe("");
		setPaneCutoff("tester", undefined);
		expect([a, b].map((n) => n.hidden || n.inert || n.displayNone)).toEqual([false, false]);
		expect(names(log)).toEqual(["banner", "a", "b", "foot", "q"]);
	});

	test("shows the placeholder in an empty log, before the foot, and hides entries that arrive later", () => {
		const { log, observed } = pane("tester");
		const banner = make("banner");
		setPaneBanner("tester", banner);
		setPaneFoot("tester", make("foot"));
		setPaneCutoff("tester", { all: true, placeholder: () => make("ph") });
		expect(names(log)).toEqual(["banner", "ph", "foot"]);
		const x = make("x");
		appendToLog(log, x);
		observed();
		expect(x.hidden).toBe(true);
		expect(names(log)).toEqual(["banner", "ph", "x", "foot"]);
	});

	test("shows the placeholder in a log with nothing else, and re-applies after a rebuild with one placeholder", () => {
		const { log, observed } = pane("builder");
		let built = 0;
		setPaneCutoff("builder", { all: true, placeholder: () => (built++, make("ph")) });
		expect(names(log)).toEqual(["ph"]);
		for (let i = 0; i < 2; i++) {
			for (const c of log.children.slice()) c.remove();
			const y = make("y");
			log.append(y);
			observed();
			expect(y.hidden).toBe(true);
			expect(names(log)).toEqual(["ph", "y"]);
		}
		expect(built).toBe(1);
	});

	test("switching between before and all moves the placeholder", () => {
		const { log, calls } = pane("tester");
		const [a, b] = ["a", "b"].map(make) as El[];
		log.append(a, b);
		calls.set("t1", b);
		setPaneCutoff("tester", { before: "t1", placeholder: () => make("ph1") });
		expect([a.hidden, b.hidden]).toEqual([true, false]);
		setPaneCutoff("tester", { all: true, placeholder: () => make("ph2") });
		expect([a.hidden, b.hidden]).toEqual([true, true]);
		expect(names(log)).toEqual(["ph2", "a", "b"]);
	});
});

describe("setPaneFoot", () => {
	test("stays at the end, above queued steers, through appends and rebuilds", () => {
		const { log, observed } = pane("tester");
		const foot = make("foot");
		setPaneFoot("tester", foot);
		expect(names(log)).toEqual(["foot"]);
		appendToLog(log, make("a"));
		expect(names(log)).toEqual(["a", "foot"]);
		const q = make("q");
		setQueued(q, true);
		log.append(q);
		appendToLog(log, make("b"));
		expect(names(log)).toEqual(["a", "b", "foot", "q"]);
		expect(lastAboveQueued(log)?.name).toBe("b");
		expect(firstQueued(log)?.name).toBe("q");
		// A plain append after the queued steers leaves the foot just above the first of them.
		log.append(make("c"));
		observed();
		expect(names(log)).toEqual(["a", "b", "foot", "q", "c"]);
	});

	test("survives being removed by a rebuild and can be cleared or moved", () => {
		const { log, observed } = pane("tester");
		const other = pane("builder");
		const foot = make("foot");
		setPaneFoot("tester", foot);
		log.append(make("a"));
		foot.remove();
		observed();
		expect(names(log)).toEqual(["a", "foot"]);
		setPaneFoot("builder", foot);
		expect(names(log)).toEqual(["a"]);
		expect(names(other.log)).toEqual(["foot"]);
		setPaneFoot("builder", undefined);
		expect(names(other.log)).toEqual([]);
		expect(foot.dataset.foot).toBeUndefined();
	});
});
