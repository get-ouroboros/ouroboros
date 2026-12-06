import { describe, expect, test } from "bun:test";
import { sessionKeyIndex, sessionKeyPick } from "../src/sessionKeys.ts";

const ctrl = (key: string, code: string, mods: Partial<Record<"metaKey" | "altKey" | "shiftKey" | "ctrlKey", boolean>> = {}) => ({
	key,
	code,
	ctrlKey: true,
	metaKey: false,
	altKey: false,
	shiftKey: false,
	...mods,
});

describe("sessionKeyIndex", () => {
	test("top-row digits 1-9", () => {
		for (let n = 1; n <= 9; n++) expect(sessionKeyIndex(ctrl(String(n), `Digit${n}`))).toBe(n - 1);
	});

	test("top row on a layout whose unshifted keys are not digits (AZERTY)", () => {
		expect(sessionKeyIndex(ctrl("&", "Digit1"))).toBe(0);
		expect(sessionKeyIndex(ctrl("ç", "Digit9"))).toBe(8);
	});

	test("numpad digits with NumLock on", () => {
		expect(sessionKeyIndex(ctrl("4", "Numpad4"))).toBe(3);
	});

	test("numpad keys with NumLock off stay arrows, Home, End", () => {
		expect(sessionKeyIndex(ctrl("ArrowLeft", "Numpad4"))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("End", "Numpad1"))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("Home", "Numpad7"))).toBeUndefined();
	});

	test("0, letters and other modifiers are not hotkeys", () => {
		expect(sessionKeyIndex(ctrl("0", "Digit0"))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("n", "KeyN"))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("1", "Digit1", { ctrlKey: false }))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("1", "Digit1", { metaKey: true }))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("1", "Digit1", { altKey: true }))).toBeUndefined();
		expect(sessionKeyIndex(ctrl("!", "Digit1", { shiftKey: true }))).toBeUndefined();
	});
});

describe("sessionKeyPick", () => {
	const ids = ["b", "a", "c"];

	test("picks the session at that list position and switches to it", () => {
		expect(sessionKeyPick(ctrl("3", "Digit3"), ids, "b")).toEqual({ id: "c", switch: true });
	});

	test("the session on show is consumed but not switched to", () => {
		expect(sessionKeyPick(ctrl("1", "Digit1"), ids, "b")).toEqual({ id: "b", switch: false });
	});

	test("compares with the session on show, not the first listed", () => {
		// No ?session= in the URL: the server shows its first session ("a"), which the list puts second.
		expect(sessionKeyPick(ctrl("1", "Digit1"), ids, "a")).toEqual({ id: "b", switch: true });
		expect(sessionKeyPick(ctrl("2", "Digit2"), ids, "a")).toEqual({ id: "a", switch: false });
	});

	test("a digit past the list, or not a hotkey, lets the key through", () => {
		expect(sessionKeyPick(ctrl("4", "Digit4"), ids, "b")).toBeUndefined();
		expect(sessionKeyPick(ctrl("c", "KeyC"), ids, "b")).toBeUndefined();
	});
});
