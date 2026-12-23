import { describe, expect, test } from "bun:test";
import { DEFAULT_PASSES } from "@get-ouroboros/ouroboros-protocol";
import { parseLoopReviewCommand } from "../src/loopReviewCommand.ts";

describe("parseLoopReviewCommand", () => {
	test("reads a prompt, with the default number of passes", () => {
		expect(parseLoopReviewCommand("/loop-review tidy the parser")).toEqual({ passes: DEFAULT_PASSES, prompt: "tidy the parser" });
		expect(parseLoopReviewCommand("/lr tidy the parser")).toEqual({ passes: DEFAULT_PASSES, prompt: "tidy the parser" });
		expect(parseLoopReviewCommand("/lr")).toEqual({ passes: DEFAULT_PASSES, prompt: "" });
	});
	test("takes a leading all-digits word as the count", () => {
		expect(parseLoopReviewCommand("/lr 5 tidy up")).toEqual({ passes: 5, prompt: "tidy up" });
		expect(parseLoopReviewCommand("/loop-review 2")).toEqual({ passes: 2, prompt: "" });
		expect(parseLoopReviewCommand("/lr 3 404 pages need work")).toEqual({ passes: 3, prompt: "404 pages need work" });
		expect(parseLoopReviewCommand("/lr 3rd attempt")).toEqual({ passes: DEFAULT_PASSES, prompt: "3rd attempt" });
		expect(parseLoopReviewCommand("/lr -1 x")).toEqual({ passes: DEFAULT_PASSES, prompt: "-1 x" });
	});
	test("returns an out-of-range count as is", () => {
		expect(parseLoopReviewCommand("/lr 0 x")).toEqual({ passes: 0, prompt: "x" });
		expect(parseLoopReviewCommand("/lr 404 pages")).toEqual({ passes: 404, prompt: "pages" });
	});
	test("keeps a multi-line prompt's formatting", () => {
		expect(parseLoopReviewCommand("/lr 2\nfix:\n\n  - a\n  - b")).toEqual({ passes: 2, prompt: "fix:\n\n  - a\n  - b" });
		expect(parseLoopReviewCommand("/lr\nfirst\n  second")).toEqual({ passes: DEFAULT_PASSES, prompt: "first\n  second" });
	});
	test("matches only this command", () => {
		for (const text of ["/loop", "/loop 3", "/loop-reviews x", "/lrx", "/LR x", "/Loop-Review x", "hi /lr x"]) expect(parseLoopReviewCommand(text)).toBeUndefined();
	});
});
