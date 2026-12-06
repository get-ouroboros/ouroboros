import { describe, expect, test } from "bun:test";
import { BAR_WIDTH, clampPos, foldTarget, MIN_SIZE } from "../src/btwRect.ts";

const wide = { width: 1440, height: 900 };
const right = (r: { left: number; width: number }) => r.left + r.width;

describe("foldTarget", () => {
	const from = { left: 900, top: 100, width: 448, height: 560 };

	test("collapses to the bar, keeping the right edge", () => {
		const to = foldTarget(from, true, { barHeight: 50, viewport: wide });
		expect(to).toEqual({ left: right(from) - BAR_WIDTH, top: 100, width: BAR_WIDTH, height: 50 });
	});

	test("expands back to the restored size, keeping the right edge", () => {
		const bar = foldTarget(from, true, { barHeight: 50, viewport: wide });
		const to = foldTarget(bar, false, { restore: { width: 448, height: 560 }, barHeight: 50, viewport: wide });
		expect(to).toEqual(from);
	});

	test("expands from where the bar was dragged", () => {
		const bar = { left: 200, top: 300, width: BAR_WIDTH, height: 50 };
		const to = foldTarget(bar, false, { restore: { width: 448, height: 400 }, barHeight: 50, viewport: wide });
		expect(to).toEqual({ left: right(bar) - 448, top: 300, width: 448, height: 400 });
	});

	test("caps the restored size to the viewport so the right edge still holds", () => {
		const narrow = { width: 400, height: 300 };
		const bar = { left: 112, top: 8, width: BAR_WIDTH, height: 50 };
		const to = foldTarget(bar, false, { restore: { width: 500, height: 600 }, barHeight: 50, viewport: narrow });
		expect(to.width).toBe(384);
		expect(to.height).toBe(284);
		expect(right(to)).toBe(right(bar));
		expect(to.left).toBe(8);
	});

	test("never goes below the minimum size, as CSS min-width beats max-width", () => {
		const tiny = { width: 200, height: 150 };
		expect(foldTarget(from, true, { barHeight: 50, viewport: tiny }).width).toBe(MIN_SIZE.width);
		const to = foldTarget({ ...from, width: BAR_WIDTH }, false, { restore: { width: 448, height: 560 }, barHeight: 50, viewport: tiny });
		expect(to.width).toBe(MIN_SIZE.width);
		expect(to.height).toBe(MIN_SIZE.height);
	});

	test("keeps the title bar on screen", () => {
		const to = foldTarget({ left: 1400, top: 890, width: 448, height: 560 }, true, { barHeight: 50, viewport: wide });
		expect(to.left).toBe(wide.width - 120);
		expect(to.top).toBe(wide.height - 44);
	});
});

describe("clampPos", () => {
	test("leaves an on-screen box alone", () => {
		expect(clampPos({ left: 100, top: 100, width: 300, height: 300 }, wide)).toEqual({ left: 100, top: 100 });
	});

	test("keeps part of the title bar reachable on each side", () => {
		expect(clampPos({ left: -1000, top: -50, width: 300, height: 300 }, wide)).toEqual({ left: 8 - 300 + 120, top: 8 });
	});
});
