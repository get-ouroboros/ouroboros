import { expect, test } from "bun:test";
import { keyPresses } from "../src/keys.ts";

test("plain keys pass through", () => {
	expect(keyPresses("r")).toBe("r");
	expect(keyPresses("R")).toBe("R");
	expect(keyPresses("bc")).toBe("bc");
});

test("a background-color reply and a cursor report leave no keys, with either string terminator", () => {
	expect(keyPresses("\x1b]11;rgb:f0f0/eeee/e6e6\x07\x1b[24;1R")).toBe("");
	expect(keyPresses("\x1b]11;rgb:f0f0/eeee/e6e6\x1b\\\x1b[5;1R")).toBe("");
	expect(keyPresses("\x1bP>|xterm(388)\x1b\\")).toBe("");
});

test("a reply split across reads leaks no letters", () => {
	expect(keyPresses("\x1b]11;rgb:f0f0/ee")).toBe("");
});

test("escape sequences ending in a bound letter are dropped", () => {
	expect(keyPresses("\x1bOR")).toBe("");
	expect(keyPresses("\x1b[1;5R")).toBe("");
	expect(keyPresses("\x1bb")).toBe("");
});

test("Ctrl+C and Ctrl+D survive any escape sequence before them", () => {
	expect(keyPresses("\x1b]\x03")).toBe("\x03");
	expect(keyPresses("\x1bP\x04")).toBe("\x04");
	expect(keyPresses("\x1b_\x03")).toBe("\x03");
	expect(keyPresses("\x1b]11;rgb:f0f0\x03")).toBe("\x03");
	expect(keyPresses("\x1b\x03")).toContain("\x03");
});
