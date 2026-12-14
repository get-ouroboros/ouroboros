import { describe, expect, test } from "bun:test";
import { subagentStep } from "../src/subagentKeys.ts";

type Mods = Partial<Record<"metaKey" | "altKey" | "shiftKey" | "ctrlKey", boolean>>;
const press = (key: string, code: string, mods: Mods = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

describe("subagentStep", () => {
	test("Ctrl+/ steps forward, Ctrl+Shift+/ back", () => {
		expect(subagentStep(press("/", "Slash", { ctrlKey: true }))).toBe(1);
		expect(subagentStep(press("?", "Slash", { ctrlKey: true, shiftKey: true }))).toBe(-1);
	});

	test("a shifted / on other layouts (German Shift+7) still steps forward", () => {
		expect(subagentStep(press("/", "Digit7", { ctrlKey: true, shiftKey: true }))).toBe(1);
	});

	test("off Latin layouts the physical key counts", () => {
		expect(subagentStep(press(".", "Slash", { ctrlKey: true }))).toBeUndefined();
		expect(subagentStep(press("ю", "Slash", { ctrlKey: true }))).toBe(1);
		expect(subagentStep(press("Ю", "Slash", { ctrlKey: true, shiftKey: true }))).toBe(-1);
	});

	test("only with Ctrl alone", () => {
		expect(subagentStep(press("/", "Slash"))).toBeUndefined();
		expect(subagentStep(press("/", "Slash", { metaKey: true }))).toBeUndefined();
		expect(subagentStep(press("/", "Slash", { ctrlKey: true, altKey: true }))).toBeUndefined();
		expect(subagentStep(press("/", "Slash", { ctrlKey: true, metaKey: true }))).toBeUndefined();
	});

	test("other keys are not the hotkey", () => {
		expect(subagentStep(press("1", "Digit1", { ctrlKey: true }))).toBeUndefined();
		expect(subagentStep(press("Control", "ControlLeft", { ctrlKey: true }))).toBeUndefined();
	});
});
