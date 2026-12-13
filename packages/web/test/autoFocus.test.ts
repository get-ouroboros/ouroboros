import { afterEach, describe, expect, test } from "bun:test";
import { autoFocus } from "../src/dom.ts";

const g = globalThis as Record<string, unknown>;
const hadMatchMedia = "matchMedia" in g;
const prevMatchMedia = g.matchMedia;
afterEach(() => {
	if (hadMatchMedia) g.matchMedia = prevMatchMedia;
	else delete g.matchMedia;
});

function fakeTarget() {
	const calls: (FocusOptions | undefined)[] = [];
	return { calls, el: { focus: (o?: FocusOptions) => calls.push(o) } as unknown as HTMLElement };
}
const setTouch = (matches: boolean) => {
	g.matchMedia = (q: string) => ({ matches: matches && q === "(hover: none) and (pointer: coarse)" });
};

describe("autoFocus", () => {
	test("focuses on a desktop, passing the options on", () => {
		setTouch(false);
		const t = fakeTarget();
		autoFocus(t.el, { preventScroll: true });
		expect(t.calls).toEqual([{ preventScroll: true }]);
	});
	test("skips focus on a touch-first device", () => {
		setTouch(true);
		const t = fakeTarget();
		autoFocus(t.el);
		expect(t.calls).toEqual([]);
	});
	test("focuses when matchMedia is missing", () => {
		delete g.matchMedia;
		const t = fakeTarget();
		autoFocus(t.el);
		expect(t.calls).toEqual([undefined]);
	});
	test("ignores a missing target", () => {
		setTouch(false);
		expect(() => autoFocus(null)).not.toThrow();
		expect(() => autoFocus(undefined)).not.toThrow();
	});
});
