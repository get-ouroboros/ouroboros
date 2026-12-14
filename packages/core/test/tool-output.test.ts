import { describe, expect, test } from "bun:test";
import { agyToolOutput, toolOutput, toolText } from "../src/backends/tool-detail.ts";

describe("toolOutput with JSON strings", () => {
	test("unwraps a JSON string carrying text", () => {
		expect(toolOutput('{"output":"hello\\nworld","exitCode":0}')).toBe("hello\nworld");
		expect(toolOutput([{ type: "text", text: '{"text":"hi"}' }])).toBe("hi");
	});

	test("unwraps agy's native shell result with a snake_case exit_code", () => {
		const text = "Command exited with code 0.\n\nCommand output:\nOn branch main\r\n";
		expect(toolOutput(JSON.stringify({ output: text, exit_code: 0 }, null, 2))).toBe(text);
		expect(toolOutput({ output: text, exit_code: 1 })).toBe(text);
	});

	test("unwraps nested JSON text", () => {
		expect(toolOutput(JSON.stringify({ result: JSON.stringify({ message: "done" }) }))).toBe("done");
	});

	test("pretty-prints structured JSON", () => {
		expect(toolOutput('{"files":["a.ts","b.ts"],"count":2}')).toBe(JSON.stringify({ files: ["a.ts", "b.ts"], count: 2 }, null, 2));
		expect(toolOutput("[1,2]")).toBe("[\n  1,\n  2\n]");
	});

	test("leaves plain and invalid-JSON text alone", () => {
		expect(toolOutput("plain")).toBe("plain");
		expect(toolOutput("{not json")).toBe("{not json");
	});

	test("agyToolOutput renders JSON-valued fields readably", () => {
		expect(agyToolOutput({ toolSummary: "x", output: '{"text":"ok"}' })).toBe("ok");
	});
});

describe("toolText", () => {
	test("keeps a long result whole, where toolOutput truncates it", () => {
		const report = "x".repeat(20000);
		expect(toolText([{ type: "text", text: report }])).toBe(report);
		expect(toolOutput(report)!.length).toBeLessThan(report.length);
		expect(toolText("")).toBeUndefined();
	});
});

test("agy single-key JSON output shows just the value", () => {
	expect(toolOutput('{"output":"a.ts\\nb.ts"}')).toBe("a.ts\nb.ts");
	expect(toolOutput('{"files":["a","b"]}')).toBe('[\n  "a",\n  "b"\n]');
	expect(toolOutput('{"a":1,"b":2}')).toBe('{\n  "a": 1,\n  "b": 2\n}');
	expect(agyToolOutput({ toolSummary: "x", count: 3 })).toBe("3");
});

test("an already-parsed agy result object shows its output value", () => {
	expect(toolOutput({ output: "Command exited with code 0.\n\nCommand output:\nok" })).toBe("Command exited with code 0.\n\nCommand output:\nok");
	expect(toolOutput({ result: { a: 1 } })).toBe('{\n  "a": 1\n}');
	expect(toolOutput({ files: ["a"], count: 1 })).toBe(JSON.stringify({ files: ["a"], count: 1 }, null, 2));
	expect(toolOutput({ type: "content" })).toBe(JSON.stringify({ type: "content" }, null, 2));
});
