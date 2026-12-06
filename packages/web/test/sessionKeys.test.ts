import { describe, expect, test } from "bun:test";
import { sessionKeys } from "../src/sessionKeys.ts";

type Mods = Partial<Record<"metaKey" | "altKey" | "shiftKey" | "ctrlKey" | "repeat", boolean>>;
const press = (key: string, code: string, mods: Mods = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...mods });

const MAC = sessionKeys("MacIntel");
const WIN = sessionKeys("Win32");
const LINUX = sessionKeys("Linux x86_64");
const ctrl = { ctrlKey: true };
const alt = { altKey: true };
const ctrlAlt = { ctrlKey: true, altKey: true };

const ids = ["b", "a", "c", "d", "e", "f", "g", "h", "i"];
/** The 0-based position a keydown picks, or what else it does. */
const picks = (keys: ReturnType<typeof sessionKeys>, ev: ReturnType<typeof press>) => {
	const r = keys.keyDown(ev, ids, undefined);
	return typeof r === "string" ? r : ids.indexOf(r.id);
};

describe("shortcut", () => {
	test("Ctrl on the Mac and iPad, Alt on Windows, Ctrl+Alt on Linux and elsewhere", () => {
		expect(MAC.shortcut(0)).toBe("Control+1");
		expect(sessionKeys("iPad").shortcut(0)).toBe("Control+1");
		expect(WIN.shortcut(1)).toBe("Alt+2");
		expect(LINUX.shortcut(8)).toBe("Control+Alt+9");
		expect(sessionKeys("").shortcut(0)).toBe("Control+Alt+1");
	});
});

describe("keyDown: hotkeys", () => {
	test("each platform's modifier with top-row digits 1-9", () => {
		for (let n = 1; n <= 9; n++) {
			expect(picks(MAC, press(String(n), `Digit${n}`, ctrl))).toBe(n - 1);
			expect(picks(WIN, press(String(n), `Digit${n}`, alt))).toBe(n - 1);
			expect(picks(LINUX, press(String(n), `Digit${n}`, ctrlAlt))).toBe(n - 1);
		}
	});

	test("another platform's modifier is not a hotkey", () => {
		expect(picks(MAC, press("1", "Digit1", alt))).toBe("hide");
		expect(picks(MAC, press("1", "Digit1", ctrlAlt))).toBe("hide");
		expect(picks(WIN, press("1", "Digit1", ctrl))).toBe("hide");
		expect(picks(WIN, press("1", "Digit1", ctrlAlt))).toBe("hide");
		expect(picks(LINUX, press("1", "Digit1", ctrl))).toBe("hide");
		expect(picks(LINUX, press("1", "Digit1", alt))).toBe("hide");
	});

	test("top row on a layout whose unshifted keys are not digits (AZERTY)", () => {
		expect(picks(MAC, press("&", "Digit1", ctrl))).toBe(0);
		expect(picks(LINUX, press("ç", "Digit9", ctrlAlt))).toBe(8);
	});

	test("numpad digits with NumLock on, except Alt alone (Windows Alt codes)", () => {
		expect(picks(MAC, press("4", "Numpad4", ctrl))).toBe(3);
		expect(picks(LINUX, press("4", "Numpad4", ctrlAlt))).toBe(3);
		expect(picks(WIN, press("4", "Numpad4", alt))).toBe("hide");
	});

	test("numpad keys with NumLock off stay arrows, Home, End", () => {
		expect(picks(MAC, press("ArrowLeft", "Numpad4", ctrl))).toBe("hide");
		expect(picks(LINUX, press("End", "Numpad1", ctrlAlt))).toBe("hide");
		expect(picks(MAC, press("Home", "Numpad7", ctrl))).toBe("hide");
	});

	test("0, letters and extra modifiers are not hotkeys", () => {
		expect(picks(MAC, press("0", "Digit0", ctrl))).toBe("hide");
		expect(picks(MAC, press("m", "KeyM", ctrl))).toBe("hide");
		expect(picks(MAC, press("1", "Digit1"))).toBe("hide");
		expect(picks(MAC, press("1", "Digit1", { ...ctrl, metaKey: true }))).toBe("hide");
		expect(picks(WIN, press("!", "Digit1", { ...alt, shiftKey: true }))).toBe("hide");
	});

	test("switches unless the pick is the session on show, compared by id, not list position", () => {
		const list = ["b", "a", "c"];
		expect(MAC.keyDown(press("3", "Digit3", ctrl), list, "b")).toEqual({ id: "c", switch: true });
		expect(MAC.keyDown(press("1", "Digit1", ctrl), list, "b")).toEqual({ id: "b", switch: false });
		// No ?session= in the URL: the server shows its first session ("a"), which the list puts second.
		expect(MAC.keyDown(press("1", "Digit1", ctrl), list, "a")).toEqual({ id: "b", switch: true });
		expect(MAC.keyDown(press("2", "Digit2", ctrl), list, "a")).toEqual({ id: "a", switch: false });
	});

	test("a digit past the list lets the key through", () => {
		expect(MAC.keyDown(press("4", "Digit4", ctrl), ["b", "a", "c"], "b")).toBe("hide");
	});
});

describe("keyDown: showing the numbers", () => {
	test("pressing the last of the platform's modifiers, with nothing else held", () => {
		expect(picks(MAC, press("Control", "ControlLeft", ctrl))).toBe("reveal");
		expect(picks(WIN, press("Alt", "AltLeft", alt))).toBe("reveal");
		expect(picks(LINUX, press("Alt", "AltLeft", ctrlAlt))).toBe("reveal");
		expect(picks(LINUX, press("Control", "ControlLeft", ctrlAlt))).toBe("reveal");
	});

	test("a modifier's own keydown counts it as held even if the event does not say so", () => {
		expect(picks(MAC, press("Control", "ControlLeft"))).toBe("reveal");
	});

	test("a repeating modifier keeps things as they are rather than showing them again", () => {
		expect(picks(MAC, press("Control", "ControlLeft", { ...ctrl, repeat: true }))).toBe("keep");
		expect(picks(WIN, press("Alt", "AltLeft", { ...alt, repeat: true }))).toBe("keep");
	});

	test("not with only part of the modifiers, extra ones, or another key", () => {
		expect(picks(LINUX, press("Control", "ControlLeft", ctrl))).toBe("hide");
		expect(picks(WIN, press("Control", "ControlLeft", ctrl))).toBe("hide");
		expect(picks(MAC, press("Control", "ControlLeft", { ...ctrl, shiftKey: true }))).toBe("hide");
		expect(picks(MAC, press("c", "KeyC", ctrl))).toBe("hide");
	});
});

describe("keyDown: new session", () => {
	test("each platform's modifier with N", () => {
		expect(picks(MAC, press("n", "KeyN", ctrl))).toBe("new");
		expect(picks(WIN, press("n", "KeyN", alt))).toBe("new");
		expect(picks(LINUX, press("n", "KeyN", ctrlAlt))).toBe("new");
		expect(MAC.newShortcut).toBe("Control+N");
		expect(WIN.newShortcut).toBe("Alt+N");
		expect(LINUX.newShortcut).toBe("Control+Alt+N");
	});

	test("the letter follows the layout, and the physical key off Latin layouts", () => {
		// Dvorak: the key labelled N sits where QWERTY has B; QWERTY's N key types B.
		expect(picks(MAC, press("n", "KeyB", ctrl))).toBe("new");
		expect(picks(MAC, press("b", "KeyN", ctrl))).toBe("hide");
		// Cyrillic: the N key types "т".
		expect(picks(MAC, press("т", "KeyN", ctrl))).toBe("new");
	});

	test("not with another platform's modifier, extra modifiers, or another key", () => {
		expect(picks(MAC, press("n", "KeyN"))).toBe("hide");
		expect(picks(WIN, press("n", "KeyN", ctrl))).toBe("hide");
		expect(picks(LINUX, press("n", "KeyN", ctrl))).toBe("hide");
		expect(picks(MAC, press("N", "KeyN", { ...ctrl, shiftKey: true }))).toBe("hide");
		expect(picks(MAC, press("n", "KeyN", { ...ctrl, metaKey: true }))).toBe("hide");
		expect(picks(MAC, press("m", "KeyM", ctrl))).toBe("hide");
	});
});

describe("keyUp", () => {
	test("releasing one of the modifiers hides the numbers; other keys do nothing", () => {
		expect(MAC.keyUp("Control", true)).toEqual({ preventDefault: false });
		expect(LINUX.keyUp("Control", false)).toEqual({ preventDefault: false });
		expect(MAC.keyUp("Alt", true)).toBeUndefined();
		expect(WIN.keyUp("Control", true)).toBeUndefined();
		expect(MAC.keyUp("1", true)).toBeUndefined();
	});

	test("releasing Alt while the numbers show is prevented, so the browser menu does not open", () => {
		expect(WIN.keyUp("Alt", true)).toEqual({ preventDefault: true });
		expect(WIN.keyUp("Alt", false)).toEqual({ preventDefault: false });
		expect(LINUX.keyUp("Alt", true)).toEqual({ preventDefault: true });
	});
});
