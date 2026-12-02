import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { createBackend } from "../src/backends/index.ts";
import { compileEntrySource } from "../src/compile-entry.ts";

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false };

test("buildOptions is unchanged without configure", () => {
	const o = new Probe(base).options();
	expect(o.settingSources).toEqual(["user", "project", "local"]);
	expect(o.model).toBe("claude-opus-5-5");
});

test("configure rewrites the turn options with idle: false; side reflects the side-chat option", () => {
	const seen: { idle: boolean; side: boolean }[] = [];
	const configure: ClaudeBackendOptions["configure"] = (opts, ctx) => {
		seen.push(ctx);
		return { ...opts, settingSources: [] };
	};
	const o = new Probe({ ...base, configure }).options();
	expect(o.settingSources).toEqual([]);
	new Probe({ ...base, configure, side: true }).options();
	expect(seen).toEqual([
		{ idle: false, side: false },
		{ idle: false, side: true },
	]);
});

test("createBackend uses a registered backend for its kind and rejects unregistered non-Claude kinds", () => {
	const fake = new Probe(base);
	expect(createBackend("agy", base, { agy: () => fake })).toBe(fake);
	expect(createBackend("claude", base)).toBeInstanceOf(ClaudeBackend);
	expect(() => createBackend("agy", base)).toThrow(/no backend registered/);
});

test("compileEntrySource embeds web files with paths relative to the out file", () => {
	const dir = mkdtempSync(`${tmpdir()}/entry-`);
	try {
		mkdirSync(`${dir}/web/assets`, { recursive: true });
		writeFileSync(`${dir}/web/index.html`, "");
		writeFileSync(`${dir}/web/assets/a.js`, "");
		const { source, files } = compileEntrySource({ entry: `${dir}/src/main.ts`, webDir: `${dir}/web`, outFile: `${dir}/build/entry.ts` });
		expect(files).toEqual(["assets/a.js", "index.html"]);
		expect(source).toContain('import web0 from "../web/assets/a.js" with { type: "file" };');
		expect(source).toContain('await import("../src/main.ts");');
		expect(source).not.toContain("process.env");
		const withServer = compileEntrySource({ entry: `${dir}/src/main.ts`, webDir: `${dir}/web`, outFile: `${dir}/build/entry.ts`, servers: { MY_SERVER: "my-server" } }).source;
		expect(withServer).toContain('if (process.env["MY_SERVER"] === "1") {');
		expect(withServer).toContain('await import("my-server");');
		expect(withServer).toContain('} else {\n\tawait import("../src/main.ts");\n}');
		expect(() => compileEntrySource({ entry: "x", webDir: `${dir}/src`, outFile: "y" })).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
