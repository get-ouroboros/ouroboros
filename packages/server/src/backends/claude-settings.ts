// The cleanupPeriodDays Claude Code runs with. Its cleanup deletes the transcripts of every project on the machine, and
// a setting passed to one query is as good as the user's own for that sweep, so ours must never be shorter than what
// Claude Code would use without it.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What Claude Code uses when no settings file sets `cleanupPeriodDays`. */
export const CLAUDE_DEFAULT_CLEANUP_DAYS = 30;

/** `cleanupPeriodDays` in one Claude Code settings file: a positive number, else undefined (missing, unreadable, other). */
function fileDays(path: string): number | undefined {
	try {
		const v = (JSON.parse(readFileSync(path, "utf8")) as { cleanupPeriodDays?: unknown } | null)?.cleanupPeriodDays;
		return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
	} catch {
		return undefined;
	}
}

/** The `cleanupPeriodDays` Claude Code would run with on its own: the last one set among the user, project and local
 *  settings files (local wins over project, project over user), else its built-in default of 30 days. */
export function userCleanupDays(cwd: string, env: Record<string, string | undefined> = process.env): number {
	const home = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	const days = [join(home, "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")].map(fileDays).filter((d): d is number => d !== undefined);
	return days.at(-1) ?? CLAUDE_DEFAULT_CLEANUP_DAYS;
}

/** The `settings` option that gives Claude Code `days` as its cleanupPeriodDays, or undefined when the value it would
 *  use anyway is already at least that (then it applies untouched). */
export function cleanupSettings(days: number | undefined, cwd: string, env?: Record<string, string | undefined>): { cleanupPeriodDays: number } | undefined {
	if (days === undefined) return undefined;
	return userCleanupDays(cwd, env) >= days ? undefined : { cleanupPeriodDays: days };
}
