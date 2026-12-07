// The OS sandbox for the read-only agy agent. agy runs its shell commands itself and has no ACP terminals, so single
// commands can't be wrapped: the whole `agy acp` process is, and every command it starts inherits the sandbox. The
// kernel then keeps the workspace write-protected, and a domain-filtering proxy leaves only agy's own model API.

import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { sandboxAvailable } from "@get-ouroboros/ouroboros-server/backends/sandbox";
import { appHome, sessionsDir } from "@get-ouroboros/ouroboros-server/persist";
import { settingsPath } from "@get-ouroboros/ouroboros-server/settings";

/** The hosts agy needs: its model API and Google sign-in. Nothing else (no GitHub, no package registries). */
const AGY_HOSTS = ["*.googleapis.com", "accounts.google.com"];

/** macOS services agy's Go runtime reaches for certificate trust, without which TLS verification fails. */
const MACH_SERVICES = ["com.apple.trustd", "com.apple.trustd.agent"];

/** p with symlinks resolved, or p itself if it doesn't exist. */
function real(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** p and, if it differs, its real path. Seatbelt matches the real path, and srt keeps a symlink that points outside
 *  its own tree as given, so a deny on a symlinked workspace alone would not hold. */
const both = (p: string) => [p, real(p)];

/** Where the sandbox may write: agy's state, and scratch space for the commands it runs. The workspace is not here. */
function writablePaths(home: string, temp: string): string[] {
	return [join(home, ".gemini", "antigravity-cli"), temp, "/tmp", "/private/tmp", real(temp)];
}

/** The directories of cwd's git repository: its git dir and, in a linked worktree, the shared common dir outside cwd. */
function gitDirs(cwd: string): string[] {
	try {
		const out = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd, stdout: "pipe", stderr: "ignore" });
		return out.exitCode === 0 ? out.stdout.toString().split("\n").filter(Boolean) : [];
	} catch {
		return [];
	}
}

/** Paths the sandbox may not read: the app's own files. A saved session holds the page's token (and settings the ntfy
 *  token), and sandboxed commands can reach the server on localhost (agy needs allowLocalBinding), so with the token a
 *  command could drive the server, e.g. message the builder, which writes files. */
function secretPaths(): string[] {
	return [appHome(), sessionsDir(), settingsPath()];
}

const unique = (paths: string[]) => [...new Set(paths)];

/** The sandbox for an agy whose workspace is `cwd`. Only `filesystem` differs between workspaces; the rest (network,
 *  PTYs, mach services) is fixed when the sandbox is first set up. */
export function sandboxConfig(cwd: string, home = homedir(), temp = tmpdir()): SandboxRuntimeConfig {
	return {
		allowPty: true, // agy runs each command in a PTY.
		network: {
			allowedDomains: AGY_HOSTS,
			deniedDomains: [],
			// agy's language server listens on 127.0.0.1 (macOS; Linux gives the sandbox its own loopback).
			allowLocalBinding: true,
			allowMachLookup: MACH_SERVICES,
		},
		filesystem: {
			denyRead: unique(secretPaths().flatMap(both)),
			allowWrite: unique(writablePaths(home, temp)),
			// Wins over allowWrite, so a workspace in a temp dir stays protected.
			denyWrite: unique([cwd, ...gitDirs(cwd)].flatMap(both)),
		},
	};
}

/** Whether agy can be sandboxed here: macOS Seatbelt, or Linux bubblewrap, socat and ripgrep (which srt needs, unlike
 *  Claude Code, which brings its own). False means no sandbox on this platform; a failure to set one up where it is
 *  supported is an error from wrapAgy. */
export function agySandboxAvailable(): boolean {
	return sandboxAvailable() && SandboxManager.isSupportedPlatform() && (process.platform !== "linux" || !!Bun.which("rg"));
}

let ready: Promise<void> | undefined;

function initialize(cwd: string): Promise<void> {
	return (ready ??= SandboxManager.initialize(sandboxConfig(cwd), async ({ host }) => {
		if (process.env.OUROBOROS_DEBUG) console.error(`[agy sandbox] denied network access to ${host}`);
		return false;
	}).catch((e) => {
		ready = undefined;
		throw e;
	}));
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * `cmd` (the agy argv) wrapped in the read-only sandbox for `cwd`, with the environment to run it in, and `cleanup`,
 * to call once when the process has exited or will not be started (on Linux it releases what bwrap left behind).
 */
export async function wrapAgy(cmd: string[], cwd: string): Promise<{ argv: string[]; env: NodeJS.ProcessEnv; cleanup: () => void }> {
	// bwrap skips a read deny whose path doesn't exist yet, and the app creates these only when it first saves.
	if (process.platform === "linux") for (const dir of [appHome(), sessionsDir()]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	await initialize(cwd);
	const { filesystem } = sandboxConfig(cwd);
	// srt points TMPDIR at /tmp/claude, which may not exist; the usual temp dir is writable.
	const command = `TMPDIR=${quote(tmpdir())} ${cmd.map(quote).join(" ")}`;
	const { argv, env } = await SandboxManager.wrapWithSandboxArgv(command, undefined, { filesystem }, undefined, cwd);
	let done = false;
	const cleanup = () => {
		if (done) return;
		done = true;
		SandboxManager.cleanupAfterCommand();
	};
	return { argv, env: { ...process.env, ...env }, cleanup };
}
