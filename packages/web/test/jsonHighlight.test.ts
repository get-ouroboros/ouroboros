import { describe, expect, test } from "bun:test";
import { toJsonText, tokenizeJson } from "../src/jsonHighlight.ts";

const kinds = (t: string) =>
	tokenizeJson(t)
		.filter((x) => x.kind)
		.map((x) => [x.kind, x.text]);

describe("toJsonText", () => {
	test("pretty-prints JSON strings", () => {
		expect(toJsonText('{"a":1,"b":[true]}')).toEqual({ text: '{\n  "a": 1,\n  "b": [\n    true\n  ]\n}', json: true });
		expect(toJsonText('  [1,2]').json).toBe(true);
	});
	test("leaves other strings alone", () => {
		expect(toJsonText("hello")).toEqual({ text: "hello", json: false });
		expect(toJsonText("{oops")).toEqual({ text: "{oops", json: false });
	});
	test("stringifies non-strings", () => {
		expect(toJsonText({ a: 1 })).toEqual({ text: '{\n  "a": 1\n}', json: true });
		expect(toJsonText(5)).toEqual({ text: "5", json: true });
		expect(toJsonText(undefined)).toEqual({ text: "undefined", json: false });
		const loop: Record<string, unknown> = {};
		loop.self = loop;
		expect(toJsonText(loop).json).toBe(false);
	});
});

describe("tokenizeJson", () => {
	test("round-trips", () => {
		const t = toJsonText({ a: "x\"y", b: [1, -2.5e3, null, false], c: { d: "e" } }).text;
		expect(
			tokenizeJson(t)
				.map((x) => x.text)
				.join(""),
		).toBe(t);
		expect(
			tokenizeJson("plain text, no json")
				.map((x) => x.text)
				.join(""),
		).toBe("plain text, no json");
	});
	test("keys versus strings", () => {
		expect(tokenizeJson('{"k": "v"}')).toEqual([{ text: "{" }, { text: '"k"', kind: "key" }, { text: ":" }, { text: " " }, { text: '"v"', kind: "str" }, { text: "}" }]);
		expect(kinds('"k" : 1')).toEqual([["key", '"k"'], ["num", "1"]]);
	});
	test("escaped quotes stay inside a string", () => {
		expect(kinds('"a\\"b"')).toEqual([["str", '"a\\"b"']]);
	});
	test("numbers and literals", () => {
		expect(kinds("[-1, 2.5, 3e10, -4.2E-3]")).toEqual([["num", "-1"], ["num", "2.5"], ["num", "3e10"], ["num", "-4.2E-3"]]);
		expect(kinds("[true,false,null]")).toEqual([["lit", "true"], ["lit", "false"], ["lit", "null"]]);
	});
});
