import { describe, expect, test } from "bun:test";
import { cleanTitle } from "../src/title.ts";

describe("cleanTitle", () => {
	test("takes the first line and strips quotes and the trailing period", () => {
		expect(cleanTitle('"Fix open autocomplete."\nmore')).toBe("Fix open autocomplete");
	});

	test("drops an echoed <task> framing instead of returning it as the title", () => {
		expect(cleanTitle("<task>\nFix open command autocompletion\n</task>")).toBe("Fix open command autocompletion");
		expect(cleanTitle("<task>Fix open autocomplete</task>")).toBe("Fix open autocomplete");
	});

	test("unwraps a <title> tag", () => {
		expect(cleanTitle("<title>Fix open autocomplete</title>")).toBe("Fix open autocomplete");
	});

	test("keeps tags mentioned inside the title", () => {
		expect(cleanTitle("Update <title> tag in index.html")).toBe("Update <title> tag in index.html");
		expect(cleanTitle("Fix <task> framing in cleanTitle")).toBe("Fix <task> framing in cleanTitle");
	});

	test("unwraps a <title> tag after a Title: prefix", () => {
		expect(cleanTitle("Title: <title>Fix open autocomplete</title>")).toBe("Fix open autocomplete");
	});

	test("a reply that is only tags gives no title", () => {
		expect(cleanTitle("<task>\n</task>")).toBeUndefined();
	});
});
