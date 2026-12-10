import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { gitCommit, isCompiled, VERSION } from "../src/version.ts";

const root = join(import.meta.dir, "..");

test("running from source is marked (dev), whatever the work tree's state", () => {
	expect(isCompiled).toBe(false);
	expect(VERSION.startsWith(`${pkg.version} `)).toBe(true);
	expect(VERSION.endsWith(" (dev)")).toBe(true);
});

test("gitCommit is just the short hash", () => {
	const head = Bun.spawnSync(["git", "-C", root, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
	expect(gitCommit()).toBe(head);
});

// Bundles src/version.ts as `bun run compile` does, with OUROBOROS_COMMIT defined, and loads the result.
const compiled = async (commit: string) => {
	const dir = mkdtempSync(join(tmpdir(), "ouroboros-version-"));
	try {
		const out = await Bun.build({ entrypoints: [join(root, "src/version.ts")], outdir: dir, target: "bun", define: { OUROBOROS_COMMIT: JSON.stringify(commit) } });
		expect(out.success).toBe(true);
		return (await import(out.outputs[0]!.path)) as typeof import("../src/version.ts");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

test("the compiled executable is never marked (dev)", async () => {
	const withCommit = await compiled("abc1234");
	expect(withCommit.isCompiled).toBe(true);
	expect(withCommit.VERSION).toBe(`${pkg.version} abc1234`);

	const noCommit = await compiled("");
	expect(noCommit.isCompiled).toBe(true);
	expect(noCommit.VERSION).toBe(pkg.version);
});
