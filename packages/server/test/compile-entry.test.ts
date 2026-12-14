import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { compileEntrySource } from "../src/compile-entry.ts";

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
