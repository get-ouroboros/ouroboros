import { afterAll, describe, expect, test } from "bun:test";
import { inNestedDropTarget } from "../src/dropTarget.ts";

class FakeEl {
	marked = false;
	parent: FakeEl | null = null;
	contains(n: FakeEl | null): boolean {
		return !!n && (n === this || this.contains(n.parent));
	}
	closest(_s: string): FakeEl | null {
		if (this.marked) return this;
		return this.parent?.closest(_s) ?? null;
	}
}
const g = globalThis as Record<string, unknown>;
const hadElement = "Element" in g;
const prevElement = g.Element;
g.Element = FakeEl;
afterAll(() => {
	if (hadElement) g.Element = prevElement;
	else delete g.Element;
});

const child = (parent: FakeEl, marked = false) => {
	const c = new FakeEl();
	c.parent = parent;
	c.marked = marked;
	return c;
};

describe("inNestedDropTarget", () => {
	const zone = new FakeEl();
	const area = child(zone, true);
	test("true inside a marked descendant, including its children", () => {
		expect(inNestedDropTarget(zone as never, area)).toBe(true);
		expect(inNestedDropTarget(zone as never, child(area))).toBe(true);
	});
	test("false elsewhere in the pane", () => {
		expect(inNestedDropTarget(zone as never, child(zone))).toBe(false);
		expect(inNestedDropTarget(zone as never, zone)).toBe(false);
	});
	test("a Text node target (Firefox) is judged by its parent element", () => {
		const text = { parentElement: area } as never;
		expect(inNestedDropTarget(zone as never, text)).toBe(true);
		expect(inNestedDropTarget(zone as never, { parentElement: child(zone) } as never)).toBe(false);
		expect(inNestedDropTarget(zone as never, { parentElement: null } as never)).toBe(false);
		expect(inNestedDropTarget(zone as never, null)).toBe(false);
	});
	test("a marked ancestor outside the zone does not count", () => {
		const outer = new FakeEl();
		outer.marked = true;
		const z = child(outer);
		expect(inNestedDropTarget(z as never, child(z))).toBe(false);
	});
});
