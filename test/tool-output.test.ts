import { describe, expect, test } from "bun:test";
import { agyToolOutput, toolOutput, toolText } from "../src/backends/tool-detail.ts";

describe("toolOutput with JSON strings", () => {
	test("unwraps a JSON string carrying text", () => {
		expect(toolOutput('{"output":"hello\\nworld","exitCode":0}')).toBe("hello\nworld");
		expect(toolOutput([{ type: "text", text: '{"text":"hi"}' }])).toBe("hi");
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
