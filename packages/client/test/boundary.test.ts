import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The client is headless: a view (such as the web package) owns every DOM touch. This keeps the line from blurring.
const FORBIDDEN: [string, RegExp][] = [
	["document", /\bdocument\b/],
	["HTMLElement", /\bHTMLElement\b/],
	["a CSS module", /\.module\.css/],
	["an element-id lookup $(", /\$\(/],
	["window.", /\bwindow\./],
];

/** The code of a source file with its comments blanked, so the doc comments may talk about the page. */
function code(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/\/\/.*$/gm, "");
}

test("the client's sources use no DOM", () => {
	const dir = join(import.meta.dir, "../src");
	const found: string[] = [];
	for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts")) continue;
		const text = code(readFileSync(join(dir, file), "utf8"));
		for (const [name, re] of FORBIDDEN) if (re.test(text)) found.push(`${file}: ${name}`);
	}
	expect(found).toEqual([]);
});
