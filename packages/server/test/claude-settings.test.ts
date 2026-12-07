import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { cleanupSettings, userCleanupDays } from "../src/backends/claude-settings.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const w = (f: string, v: unknown) => v !== undefined && writeFileSync(f, JSON.stringify({ cleanupPeriodDays: v }));
/** A fake Claude config dir and project, each optionally with a cleanupPeriodDays. */
function setup(user?: unknown, project?: unknown, local?: unknown) {
	const root = mkdtempSync(join(tmpdir(), "ouro-cleanup-"));
	dirs.push(root);
	const home = join(root, "claude");
	const cwd = join(root, "proj");
	mkdirSync(home);
	mkdirSync(join(cwd, ".claude"), { recursive: true });
	w(join(home, "settings.json"), user);
	w(join(cwd, ".claude", "settings.json"), project);
	w(join(cwd, ".claude", "settings.local.json"), local);
	return { cwd, env: { CLAUDE_CONFIG_DIR: home } };
}

test("the effective cleanupPeriodDays is the last one set (local over project over user), else Claude Code's 30", () => {
	expect(userCleanupDays(...(Object.values(setup()) as [string, Record<string, string>]))).toBe(30);
	const { cwd, env } = setup(30, 90, 10);
	expect(userCleanupDays(cwd, env)).toBe(10);
	const proj = setup(365, 90);
	expect(userCleanupDays(proj.cwd, proj.env)).toBe(90);
	const bad = setup("x", 0, -5);
	expect(userCleanupDays(bad.cwd, bad.env)).toBe(30);
});

test("cleanupSettings passes ours only when it is longer than what Claude Code would use", () => {
	const { cwd, env } = setup(100);
	expect(cleanupSettings(365, cwd, env)).toEqual({ cleanupPeriodDays: 365 });
	expect(cleanupSettings(100, cwd, env)).toBeUndefined();
	expect(cleanupSettings(30, cwd, env)).toBeUndefined();
	expect(cleanupSettings(undefined, cwd, env)).toBeUndefined();
	// No setting of theirs: Claude Code's 30-day default applies, so a shorter value of ours must not be passed.
	const none = setup();
	expect(cleanupSettings(7, none.cwd, none.env)).toBeUndefined();
	expect(cleanupSettings(30, none.cwd, none.env)).toBeUndefined();
	expect(cleanupSettings(60, none.cwd, none.env)).toEqual({ cleanupPeriodDays: 60 });
	// A shorter local value wins over a longer user one, so ours (30) must be passed.
	const local = setup(365, undefined, 10);
	expect(cleanupSettings(30, local.cwd, local.env)).toEqual({ cleanupPeriodDays: 30 });
});

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}

test("the backend passes its cleanupPeriodDays getter as the SDK settings option, read on each query", () => {
	const prev = process.env.CLAUDE_CONFIG_DIR;
	const { cwd, env } = setup(50);
	process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
	try {
		let days = 365;
		const base: ClaudeBackendOptions = { role: "builder", cwd, model: "claude-opus-5-5", readOnly: false, cleanupPeriodDays: () => days };
		const p = new Probe(base);
		expect(p.options().settings).toEqual({ cleanupPeriodDays: 365 });
		days = 20; // shorter than the effective 50: theirs stays
		expect(p.options().settings).toBeUndefined();
		expect(new Probe({ ...base, cleanupPeriodDays: undefined }).options().settings).toBeUndefined();
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
	}
});
