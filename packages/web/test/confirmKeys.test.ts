import { describe, expect, test } from "bun:test";
import { confirmKeys } from "../src/confirmKeys.ts";

type Mods = Partial<Record<"metaKey" | "altKey" | "shiftKey" | "ctrlKey" | "repeat" | "isComposing", boolean>>;
const press = (key: string, mods: Mods = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, ...mods });

const MAC = confirmKeys("MacIntel");
const WIN = confirmKeys("Win32");
const LINUX = confirmKeys("Linux x86_64");

describe("confirmKeys", () => {
	test("Cmd+Enter confirms on the Mac, Ctrl+Enter elsewhere", () => {
		expect(MAC.keyDown(press("Enter", { metaKey: true }))).toBe("ok");
		expect(MAC.keyDown(press("Enter", { ctrlKey: true }))).toBeUndefined();
		for (const k of [WIN, LINUX]) {
			expect(k.keyDown(press("Enter", { ctrlKey: true }))).toBe("ok");
			expect(k.keyDown(press("Enter", { metaKey: true }))).toBeUndefined();
		}
	});

	test("plain Enter and extra modifiers don't confirm", () => {
		expect(MAC.keyDown(press("Enter"))).toBeUndefined();
		expect(MAC.keyDown(press("Enter", { metaKey: true, shiftKey: true }))).toBeUndefined();
		expect(MAC.keyDown(press("Enter", { metaKey: true, altKey: true }))).toBeUndefined();
		expect(MAC.keyDown(press("Enter", { metaKey: true, ctrlKey: true }))).toBeUndefined();
		expect(WIN.keyDown(press("Enter", { ctrlKey: true, shiftKey: true }))).toBeUndefined();
	});

	test("Escape cancels on every platform", () => {
		for (const k of [MAC, WIN, LINUX]) expect(k.keyDown(press("Escape"))).toBe("cancel");
	});

	test("auto-repeat of a shortcut is swallowed, not acted on", () => {
		expect(MAC.keyDown(press("Enter", { metaKey: true, repeat: true }))).toBe("ignore");
		expect(WIN.keyDown(press("Escape", { repeat: true }))).toBe("ignore");
		expect(MAC.keyDown(press("a", { repeat: true }))).toBeUndefined();
	});

	test("keys during IME composition pass through", () => {
		expect(MAC.keyDown(press("Enter", { metaKey: true, isComposing: true }))).toBeUndefined();
		expect(MAC.keyDown(press("Escape", { isComposing: true }))).toBeUndefined();
	});

	test("hints follow the platform", () => {
		expect([MAC.okHint, MAC.okKeys]).toEqual(["⌘↵", "Meta+Enter"]);
		expect([WIN.okHint, WIN.okKeys]).toEqual(["Ctrl+↵", "Control+Enter"]);
	});
});
