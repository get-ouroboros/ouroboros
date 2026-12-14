import { expect, test } from "bun:test";
import { cwdView } from "../src/cwd.ts";

test("a non-hosted server shows the working directory", () => {
	expect(cwdView("/a/b", false, false)).toEqual({ text: "/a/b", title: "Working directory", hidden: false });
	expect(cwdView("/a/b", true, false).title).toBe("Working directory (permission prompts are off)");
});

test("a hosted server, or one not yet known, shows nothing", () => {
	const none = { text: "", title: "", hidden: true };
	expect(cwdView("/a/b", true, true)).toEqual(none);
	expect(cwdView("/a/b", false, undefined)).toEqual(none);
});
