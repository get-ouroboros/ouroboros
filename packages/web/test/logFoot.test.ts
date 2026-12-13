import { describe, expect, test } from "bun:test";
import { appendToLog, isQueued, lastAboveQueued, setQueued } from "../src/logFoot.ts";

/** Just enough of an element for the log-foot bookkeeping. */
class FakeEl {
	children: FakeEl[] = [];
	parentElement: FakeEl | null = null;
	dataset: Record<string, string> = {};
	constructor(public name = "") {}
	get lastElementChild() {
		return this.children.at(-1) ?? null;
	}
	get previousElementSibling() {
		const sibs = this.parentElement?.children;
		const i = sibs ? sibs.indexOf(this) : -1;
		return i > 0 ? sibs![i - 1] : null;
	}
	append(...ns: FakeEl[]) {
		for (const n of ns) {
			n.remove();
			n.parentElement = this;
			this.children.push(n);
		}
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

/** A queued steer added as renderEvent does: straight onto the foot of the log. */
function queue(log: El, name: string) {
	const n = make(name);
	setQueued(n, true);
	log.append(n);
	return n;
}

describe("log foot", () => {
	test("appends normally when nothing is queued", () => {
		const log = make();
		appendToLog(log, make("a"), make("b"));
		expect(names(log)).toEqual(["a", "b"]);
		expect(lastAboveQueued(log)?.name).toBe("b");
	});

	test("new nodes go above queued steers, which keep their order", () => {
		const log = make();
		appendToLog(log, make("turn"));
		queue(log, "A");
		queue(log, "B");
		appendToLog(log, make("note"));
		appendToLog(log, make("turn2"));
		expect(names(log)).toEqual(["turn", "note", "turn2", "A", "B"]);
		expect(lastAboveQueued(log)?.name).toBe("turn2");
	});

	test("an unqueued steer moves above those still queued", () => {
		const log = make();
		appendToLog(log, make("turn"));
		queue(log, "A");
		const b = queue(log, "B");
		setQueued(b, false);
		expect(isQueued(b)).toBe(false);
		appendToLog(log, b);
		appendToLog(log, make("later"));
		expect(names(log)).toEqual(["turn", "B", "later", "A"]);
	});

	test("lastAboveQueued is null when only queued steers are in the log", () => {
		const log = make();
		queue(log, "A");
		expect(lastAboveQueued(log)).toBeNull();
	});
});
