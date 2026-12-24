import { describe, expect, test } from "bun:test";
import { DEFAULT_PASSES } from "@get-ouroboros/ouroboros-protocol";
import { parseRepeatCommand } from "../src/repeatCommand.ts";

const COMMANDS = [
	{ name: "/super-loop", words: ["/super-loop", "/sl"] },
	{ name: "/loop-review", words: ["/loop-review", "/lr"] },
] as const;

describe("parseRepeatCommand", () => {
	for (const { name, words } of COMMANDS) {
		for (const word of words) {
			describe(word, () => {
				test("reads a prompt, with the default number of passes", () => {
					expect(parseRepeatCommand(`${word} tidy the parser`)).toEqual({ name, passes: DEFAULT_PASSES, prompt: "tidy the parser" });
					expect(parseRepeatCommand(word)).toEqual({ name, passes: DEFAULT_PASSES, prompt: "" });
				});
				test("takes a leading all-digits word as the count", () => {
					expect(parseRepeatCommand(`${word} 5 tidy up`)).toEqual({ name, passes: 5, prompt: "tidy up" });
					expect(parseRepeatCommand(`${word} 2`)).toEqual({ name, passes: 2, prompt: "" });
					expect(parseRepeatCommand(`${word} 3 404 pages need work`)).toEqual({ name, passes: 3, prompt: "404 pages need work" });
					expect(parseRepeatCommand(`${word} 3rd attempt`)).toEqual({ name, passes: DEFAULT_PASSES, prompt: "3rd attempt" });
					expect(parseRepeatCommand(`${word} -1 x`)).toEqual({ name, passes: DEFAULT_PASSES, prompt: "-1 x" });
				});
				test("returns an out-of-range count as is", () => {
					expect(parseRepeatCommand(`${word} 0 x`)).toEqual({ name, passes: 0, prompt: "x" });
					expect(parseRepeatCommand(`${word} 404 pages`)).toEqual({ name, passes: 404, prompt: "pages" });
				});
				test("keeps a multi-line prompt's formatting", () => {
					expect(parseRepeatCommand(`${word} 2\nfix:\n\n  - a\n  - b`)).toEqual({ name, passes: 2, prompt: "fix:\n\n  - a\n  - b" });
					expect(parseRepeatCommand(`${word}\nfirst\n  second`)).toEqual({ name, passes: DEFAULT_PASSES, prompt: "first\n  second" });
				});
			});
		}
	}
	test("matches only these commands", () => {
		for (const text of ["/loop", "/loop 3", "/loop-reviews x", "/lrx", "/LR x", "/Loop-Review x", "hi /lr x", "/slx", "/super-loops x", "/SL x", "/Super-Loop x", "/super x", "hi /sl x"]) expect(parseRepeatCommand(text)).toBeUndefined();
	});
});
