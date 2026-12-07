import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCli, relaunchArgs, relaunchCommand } from "../src/cli.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "relaunch-test-"));

const cfgFor = (argv: string[]) => parseCli(argv, () => { throw new Error("no"); });

test("relaunchArgs resumes the workspace when sessions started", () => {
	const cfg = cfgFor(["--rounds", "3", "--yolo", "do a thing"]);
	expect(relaunchArgs(cfg, "ws1", false)).toEqual(["--resume", "ws1"]);
	expect(relaunchArgs(cfg, "ws1", true)).toEqual(["rc", "--resume", "ws1"]);
});

test("relaunchArgs without sessions keeps only the flags that were given, never the task or --open", () => {
	const dir = tmp();
	const cfg = cfgFor(["--cwd", dir, "--rounds", "3", "--builder-model", "claude:x", "--builder-effort", "high", "--yolo", "--open", "do a thing"]);
	const args = relaunchArgs(cfg, undefined, true);
	expect(args).toEqual(["rc", "--cwd", cfg.cwd, "--builder-model", "claude:x", "--builder-effort", "high", "--rounds", "3", "--yolo"]);
	expect(args).not.toContain("--open");
	expect(args).not.toContain("do a thing");
	expect(relaunchArgs(cfgFor(["--cwd", dir]), undefined, false)).toEqual(["--cwd", cfg.cwd]);
});

test("relaunchCommand runs the compiled executable itself, or bun with the script for a source checkout", () => {
	expect(relaunchCommand("/usr/local/bin/ouroboros", undefined, ["--resume", "ws1"])).toEqual(["/usr/local/bin/ouroboros", "--resume", "ws1"]);
	expect(relaunchCommand("/opt/bun", "/repo/src/index.ts", ["--resume", "ws1"])).toEqual(["/opt/bun", "/repo/src/index.ts", "--resume", "ws1"]);
});

