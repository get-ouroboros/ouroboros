import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanMessage, commitAll, commitMessage } from "../src/git.ts";

const run = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd }).stdout.toString().trim();

test("commitMessage uses the task's first line, truncated", () => {
	expect(commitMessage("Add a button\nmore detail")).toBe("builder: Add a button");
	expect(commitMessage("x".repeat(200)).length).toBe(72);
	expect(commitMessage(undefined)).toBe("builder: simplify");
});

test("cleanMessage strips fences and quotes, caps the summary", () => {
	expect(cleanMessage("```\nFix bug\n\nBody text\n```")).toBe("Fix bug\n\nBody text");
	expect(cleanMessage('"Fix bug"')).toBe("Fix bug");
	expect(cleanMessage("  \n ")).toBeUndefined();
	expect(cleanMessage(undefined)).toBeUndefined();
	expect(cleanMessage("y".repeat(100))!.length).toBe(72);
});

test("commitAll uses the written message, falls back, and skips writing when clean", async () => {
	const dir = mkdtempSync(join(tmpdir(), "builder-git-"));
	try {
		run(dir, "init", "-q");
		run(dir, "config", "user.name", "Test");
		run(dir, "config", "user.email", "test@example.com");
		run(dir, "config", "commit.gpgsign", "false");
		writeFileSync(join(dir, "a.txt"), "hi");
		expect(await commitAll(dir, "task", async () => "```\nAdd greeting file\n\nSays hi.\n```")).toBe("Committed: Add greeting file");
		expect(run(dir, "log", "-1", "--format=%B")).toBe("Add greeting file\n\nSays hi.");
		writeFileSync(join(dir, "b.txt"), "x");
		expect(await commitAll(dir, "Add b", async () => { throw new Error("boom"); })).toBe("Committed: builder: Add b");
		writeFileSync(join(dir, "c.txt"), "x");
		expect(await commitAll(dir, "Add c", async () => "  ")).toBe("Committed: builder: Add c");
		let asked = false;
		expect(await commitAll(dir, "t", async () => { asked = true; return "x"; })).toBe("No changes to commit.");
		expect(asked).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("commitAll commits changes in a git repo and skips a clean tree", async () => {
	const dir = mkdtempSync(join(tmpdir(), "builder-git-"));
	try {
		expect(await commitAll(dir, "task")).toBeUndefined(); // not a repo
		run(dir, "init", "-q");
		run(dir, "config", "user.name", "Test");
		run(dir, "config", "user.email", "test@example.com");
		run(dir, "config", "commit.gpgsign", "false");
		writeFileSync(join(dir, "a.txt"), "hi");
		expect(await commitAll(dir, "Add a.txt\nbody")).toBe("Committed: builder: Add a.txt");
		expect(run(dir, "log", "--format=%s")).toBe("builder: Add a.txt");
		expect(run(dir, "status", "--porcelain")).toBe("");
		expect(await commitAll(dir, "again")).toBe("No changes to commit.");
		expect(run(dir, "rev-list", "--count", "HEAD")).toBe("1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
