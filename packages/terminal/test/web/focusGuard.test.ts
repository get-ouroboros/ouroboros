import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { installFocusGuard, isTextField, obscures } from "../../src/web/focusGuard.ts";

const rect = (top: number, bottom: number, left = 0, right = 100) => ({ top, bottom, left, right });
const viewport = { top: 0, bottom: 600 };

const always = () => true;
const never = () => false;

describe("obscures", () => {
	test("a field clear of the panel and in view is fine", () => {
		expect(obscures(rect(400, 460), rect(500, 600), viewport, always)).toBe(false);
	});

	test("a field the panel paints over is covered", () => {
		expect(obscures(rect(480, 540), rect(500, 600), viewport, always)).toBe(true);
	});

	test("a field floating above the panel (a drawer, a dialog) isn't", () => {
		expect(obscures(rect(480, 540), rect(500, 600), viewport, never)).toBe(false);
	});

	test("side-by-side rects don't overlap", () => {
		expect(obscures(rect(500, 560, 0, 50), rect(500, 600, 50, 100), viewport, always)).toBe(false);
	});

	test("a field pushed below the keyboard-shrunk viewport is obscured", () => {
		expect(obscures(rect(580, 640), rect(700, 800), { top: 0, bottom: 400 }, never)).toBe(true);
	});

	test("a tall field only needs about a line visible", () => {
		expect(obscures(rect(380, 600), rect(700, 800), { top: 0, bottom: 420 }, never)).toBe(false);
		expect(obscures(rect(380, 600), rect(700, 800), { top: 0, bottom: 400 }, never)).toBe(true);
	});

	test("a field scrolled off the top or in another column isn't the panel's doing", () => {
		expect(obscures(rect(-10, 15), rect(500, 600), { top: 0, bottom: 800 }, always)).toBe(false);
		expect(obscures(rect(700, 900, 0, 40), rect(500, 600, 50, 100), { top: 0, bottom: 800 }, always)).toBe(false);
	});

	test("a panel that isn't laid out hides nothing", () => {
		expect(obscures(rect(480, 540), rect(0, 0, 0, 0), viewport, always)).toBe(false);
	});
});

const make = (html: string) => {
	document.body.innerHTML = html;
	return document.body.firstElementChild;
};

describe("isTextField", () => {
	beforeAll(() => GlobalRegistrator.register());
	afterAll(() => GlobalRegistrator.unregister());

	test("textareas and text-like inputs count", () => {
		expect(isTextField(make("<textarea></textarea>"))).toBe(true);
		expect(isTextField(make("<input>"))).toBe(true);
		expect(isTextField(make('<input type="search">'))).toBe(true);
	});

	test("buttons, checkboxes and read-only fields don't", () => {
		for (const html of ['<input type="checkbox">', '<input type="button">', '<input type="range">', "<textarea readonly></textarea>", "<button></button>"]) expect(isTextField(make(html))).toBe(false);
	});

	test("null doesn't", () => {
		expect(isTextField(null)).toBe(false);
	});
});

/** A panel with a layout box (or none), a composer outside it and a field inside it, on a touch-first device. */
const setup = (laidOut = true) => {
	document.body.innerHTML = '<textarea id="composer"></textarea><section id="panel"><textarea id="inner"></textarea></section>';
	const panel = document.getElementById("panel")!;
	const size = laidOut ? 300 : 0;
	panel.getBoundingClientRect = () => ({ top: 500, bottom: 500 + size, left: 0, right: size, width: size, height: size }) as DOMRect;
	globalThis.matchMedia = ((q: string) => ({ matches: q.includes("coarse") })) as typeof matchMedia;
	let hidden = 0;
	installFocusGuard(panel, { isOpen: () => true, hide: () => hidden++ });
	return { hidden: () => hidden };
};

describe("installFocusGuard", () => {
	beforeAll(() => GlobalRegistrator.register());
	afterAll(() => GlobalRegistrator.unregister());

	test("on a touch-first device, focusing another field hides the terminal", () => {
		const g = setup();
		document.getElementById("composer")!.focus();
		expect(g.hidden()).toBe(1);
	});

	test("focusing the terminal's own field doesn't", () => {
		const g = setup();
		document.getElementById("inner")!.focus();
		expect(g.hidden()).toBe(0);
	});

	test("a panel that isn't shown (the settings page) is left alone", () => {
		const g = setup(false);
		document.getElementById("composer")!.focus();
		expect(g.hidden()).toBe(0);
	});
});
