import { afterEach, beforeEach, expect, test } from "bun:test";
import { qrCode } from "../src/qr.ts";

const KEYS = ["NO_COLOR", "FORCE_COLOR", "TERM"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const k of KEYS) {
		saved[k] = process.env[k];
		delete process.env[k];
	}
});
afterEach(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const TEST_URL = "https://example.ts.net:7777/";

test("undefined when the stream is not a terminal", () => {
	expect(qrCode(TEST_URL, { isTTY: false, columns: 200 })).toBeUndefined();
	expect(qrCode(TEST_URL, {})).toBeUndefined();
});

test("undefined when the terminal is too narrow", () => {
	expect(qrCode(TEST_URL, { isTTY: true, columns: 20 })).toBeUndefined();
});

test("plain lines with NO_COLOR, FORCE_COLOR=0 or TERM=dumb", () => {
	const tty = { isTTY: true, columns: 200 };
	process.env.NO_COLOR = "1";
	const plain = qrCode(TEST_URL, tty);
	expect(plain).toBeDefined();
	expect(plain).not.toContain("\x1b");
	delete process.env.NO_COLOR;
	process.env.FORCE_COLOR = "0";
	expect(qrCode(TEST_URL, tty)).toBe(plain);
	delete process.env.FORCE_COLOR;
	process.env.TERM = "dumb";
	expect(qrCode(TEST_URL, tty)).toBe(plain);
});

test("each line is pinned to white on black otherwise", () => {
	process.env.TERM = "xterm-256color";
	const out = qrCode(TEST_URL, { isTTY: true, columns: 200 });
	expect(out).toBeDefined();
	for (const line of out!.split("\n")) {
		expect(line.startsWith("\x1b[97;40m")).toBe(true);
		expect(line.endsWith("\x1b[0m")).toBe(true);
	}
});
