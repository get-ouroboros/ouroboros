import { describe, expect, test } from "bun:test";
import { keyboardOpen, keyboardVars, type ViewportBox } from "../src/keyboard.ts";

const vv = (o: Partial<ViewportBox>): ViewportBox => ({ height: 844, offsetTop: 0, pageTop: 0, scale: 1, ...o });

describe("keyboardVars", () => {
	test("is null when nothing covers the layout viewport", () => {
		expect(keyboardVars(844, vv({}))).toBeNull();
		expect(keyboardVars(844, vv({ height: 843.5 }))).toBeNull();
	});
	test("is null while pinch-zoomed", () => {
		expect(keyboardVars(844, vv({ height: 400, scale: 2 }))).toBeNull();
	});
	test("sizes the body to the visual viewport before WebKit pans", () => {
		expect(keyboardVars(844, vv({ height: 500 }))).toEqual([500, 0, 0, 344]);
	});
	test("follows the pan, moving the inset into the offset", () => {
		expect(keyboardVars(844, vv({ height: 500, offsetTop: 344, pageTop: 344 }))).toEqual([500, 344, 344, 0]);
		expect(keyboardVars(844, vv({ height: 500, offsetTop: 100, pageTop: 100 }))).toEqual([500, 100, 100, 244]);
	});
	test("clamps rubber-band overscroll past either end", () => {
		expect(keyboardVars(844, vv({ height: 500, offsetTop: 380, pageTop: 380 }))).toEqual([500, 344, 344, 0]);
		expect(keyboardVars(844, vv({ height: 500, offsetTop: -20, pageTop: -20 }))).toEqual([500, 0, 0, 344]);
	});
	test("clamps a stale pan when the keyboard shrinks first", () => {
		expect(keyboardVars(844, vv({ height: 544, offsetTop: 344, pageTop: 344 }))).toEqual([544, 300, 300, 0]);
	});
});

describe("keyboardOpen", () => {
	test("needs more than 120px covered", () => {
		expect(keyboardOpen(844, vv({ height: 724 }))).toBe(false);
		expect(keyboardOpen(844, vv({ height: 723 }))).toBe(true);
		expect(keyboardOpen(844, vv({ height: 400, scale: 2 }))).toBe(false);
	});
});
