// The OS sandbox for the read-only Claude agents' Bash: the kernel, not an allowlist, keeps them from writing.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { GH_READ, isReadOnlyCommand, readOnlyCommandPolicy } from "./read-only.ts";

// The read-only gh commands run outside the sandbox, which has no network, so they can still reach GitHub. Like the
// settings files' entries, they are matched by program, so only commands that pass isReadOnlyCommand may mention gh.
const GH_EXCLUDED = GH_READ.map((c) => `gh ${c}:*`);

let available: boolean | undefined;

/**
 * Whether the Claude CLI can sandbox Bash on this machine: Seatbelt (`sandbox-exec`) on macOS, bubblewrap and socat on
 * Linux. Checked once. A wrong answer is safe: the sandbox is requested with failIfUnavailable, so the query errors
 * instead of running commands unsandboxed.
 */
export function sandboxAvailable(): boolean {
	available ??=
		process.platform === "darwin"
			? existsSync("/usr/bin/sandbox-exec")
			: process.platform === "linux" && !!Bun.which("bwrap") && !!Bun.which("socat");
	return available;
}

/** A read-only agent's sandbox: the SDK `sandbox` option, and the Bash gate's check of a call when sandboxed. */
export interface ReadOnlySandbox {
	options: NonNullable<Options["sandbox"]>;
	/** Why a Bash call is refused, or undefined to allow it: any command may run, unless it could run outside the
	 *  sandbox, which then must pass isReadOnlyCommand. */
	denyReason(input: { command?: unknown; dangerouslyDisableSandbox?: unknown } | undefined): string | undefined;
}

/** The sandbox for a read-only agent: any command may run, but not write the working directory. Reads the settings
 *  files' excludedCommands now, so build one per query. */
export function readOnlySandbox(cwd: string): ReadOnlySandbox {
	const outside = outsidePatterns(cwd, GH_EXCLUDED);
	return {
		options: {
			enabled: true,
			failIfUnavailable: true,
			autoAllowBashIfSandboxed: true,
			// Ignores the model's dangerouslyDisableSandbox; denyReason refuses such calls too.
			allowUnsandboxedCommands: false,
			// By default the sandbox may write the working directory and a temp dir; only the temp dir stays writable, as
			// scratch space for test runs and caches.
			filesystem: { denyWrite: [cwd] },
			// No host is allowed, so a sandboxed command can't reach GitHub (or write to it) at all.
			network: { allowedDomains: [], strictAllowlist: true },
			excludedCommands: GH_EXCLUDED,
		},
		denyReason(input) {
			if (input?.dangerouslyDisableSandbox) return "Bash must run in the sandbox: dangerouslyDisableSandbox is not allowed.";
			const command = String(input?.command ?? "");
			if (isReadOnlyCommand(command, cwd) || (outside !== "all" && !mentions(command, outside))) return undefined;
			return `This command could run outside the sandbox, so it may run only ${readOnlyCommandPolicy(cwd)}.`;
		},
	};
}

function managedSettingsPath(): string {
	return process.platform === "darwin"
		? "/Library/Application Support/ClaudeCode/managed-settings.json"
		: "/etc/claude-code/managed-settings.json";
}

/**
 * Patterns for the programs that may run outside the sandbox: those of `own` and of `sandbox.excludedCommands` in the
 * user, project and managed settings (missing or invalid files count as empty), or "all" when an entry's program is a
 * bare wildcard (`*`, `*:*`), which takes every command out. An entry names its first word: `docker:*` and
 * `docker run *` name docker, `python*` (a glob, as in permission rules) python3 too.
 */
function outsidePatterns(cwd: string, own: string[]): RegExp[] | "all" {
	const files = [
		join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
		join(cwd, ".claude", "settings.json"),
		join(cwd, ".claude", "settings.local.json"),
		managedSettingsPath(),
	];
	const entries: unknown[] = [...own];
	for (const file of files) {
		try {
			const list = (JSON.parse(readFileSync(file, "utf8")) as { sandbox?: { excludedCommands?: unknown } }).sandbox?.excludedCommands;
			if (Array.isArray(list)) entries.push(...list);
		} catch {
			// missing or invalid: nothing excluded
		}
	}
	const words = new Set<string>();
	for (const entry of entries) {
		if (typeof entry !== "string" || !entry.trim()) continue;
		const word = entry.trim().split(/[\s:]/)[0] ?? "";
		if (word === "" || word.startsWith("*")) return "all";
		words.add(word);
	}
	// A whole word: not part of a longer name, nor a file name like gh.test.ts; a path before it still counts.
	return [...words].map((w) => new RegExp(`(?<![\\w.-])${w.split("*").map(escape).join("[^\\s;&|<>()]*")}(?![\\w.-])`));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the command names one of the programs, however it is wrapped (`bash -c`, `FOO=1 docker`). The CLI parses
 *  shell quoting and line continuations, so `g''h`, `"gh"`, `g\h` and g, backslash, newline, h name gh as well. */
function mentions(command: string, programs: RegExp[]): boolean {
	const plain = command.replace(/\\\r?\n|['"\\]/g, "");
	return programs.some((p) => p.test(plain));
}
