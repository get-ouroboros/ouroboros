import { describe, expect, test } from "bun:test";

// Each public entry, and the orders apps import them in, must load: a cycle between the page's modules shows up as a
// "before initialization" ReferenceError only when the modules really evaluate, which mocks would hide.
function load(...entries: string[]) {
	const proc = Bun.spawnSync(["bun", new URL("./fixtures/load-entries.ts", import.meta.url).pathname, ...entries], { stderr: "pipe", stdout: "pipe" });
	return { code: proc.exitCode, out: proc.stdout.toString().trim(), err: proc.stderr.toString() };
}

describe("public entries", () => {
	for (const order of [["page"], ["extend"], ["ui"], ["extend", "page"], ["page", "extend"], ["ui", "page"]]) {
		test(order.join(" then "), () => {
			const r = load(...order);
			expect(r.err).not.toContain("ReferenceError");
			expect(r.out).toBe("ok");
		});
	}
});
