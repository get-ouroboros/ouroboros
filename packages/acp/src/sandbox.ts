// The OS sandbox for the read-only agy agent. agy runs its shell commands itself and has no ACP terminals, so single
// commands can't be wrapped: the whole `agy acp` process is, and every command it starts inherits the sandbox. The
// kernel then keeps the workspace write-protected, and a domain-filtering proxy leaves only agy's own model API and,
// where the runtime can terminate TLS (Bun 1.4 or later), read-only GitHub: the proxy's request filter lets only
// reading requests through, and the GitHub token is masked, so the sandboxed process never sees the real one.

import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager, type FilterRequestCallback, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { appHome, sandboxAvailable, sessionsDir, settingsPath } from "@get-ouroboros/ouroboros-core";
import { filterGithubRequest, GITHUB_HOSTS, GITHUB_TOKEN_HOSTS } from "./github.ts";

/** The hosts agy needs: its model API and Google sign-in. OpenCode's google-ai-plan provider needs the same (checked
 *  empirically: nothing else was requested, and models.dev is not contacted). GitHub is added separately, read-only, when the runtime
 *  allows TLS termination; nothing else (no package registries). */
const AGY_HOSTS = ["*.googleapis.com", "accounts.google.com"];

/** The ACP agent a model runs under: Google's `agy acp`, or the OpenCode fallback. */
export type AcpAgent = "agy" | "opencode";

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
function writablePaths(home: string, temp: string, agent: AcpAgent = "agy"): string[] {
	if (agent === "opencode") return [...opencodeDirs(home), temp, "/tmp", "/private/tmp", real(temp)];
	return [join(home, ".gemini", "antigravity-cli"), temp, "/tmp", "/private/tmp", real(temp)];
}

/** OpenCode's data, state and cache dirs (xdg-basedir, as OpenCode resolves them): its database, logs, auth refreshes and
 *  snapshots. Its config dir is deliberately not here: it holds plugins OpenCode loads and runs outside any sandbox, so
 *  a writable one would let a read-only agent plant code for the next run. */
function opencodeDirs(home: string): string[] {
	const env = process.env;
	const xdg = (v: string | undefined, fallback: string) => join(v?.startsWith("/") ? v : join(home, fallback), "opencode");
	return [xdg(env.XDG_DATA_HOME, ".local/share"), xdg(env.XDG_STATE_HOME, ".local/state"), xdg(env.XDG_CACHE_HOME, ".cache")];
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

/** gh's config file, which holds its token in plaintext (unless it uses the keyring). */
function ghHostsFile(home: string): string {
	const env = process.env;
	if (env.GH_CONFIG_DIR) return join(env.GH_CONFIG_DIR, "hosts.yml");
	if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "gh", "hosts.yml");
	return join(home, ".config", "gh", "hosts.yml");
}

/** Whether this runtime can terminate TLS in srt's proxy (Node, or Bun 1.4 or later), which GitHub filtering needs. */
export function githubSupported(version: string = Bun.version): boolean {
	const [major = 0, minor = 0] = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
	return major > 1 || (major === 1 && minor >= 4);
}

/** The user's macOS keychains. srt's profile always lets the sandbox reach the security server, and an item whose ACL
 *  trusts /usr/bin/security (gh's token, among others) is then readable with `security find-generic-password -w`;
 *  without the keychain files there is nothing to look up. agy keeps its own sign-in in a file. */
const keychains = (home: string) => (process.platform === "darwin" ? [join(home, "Library", "Keychains")] : []);

const GITHUB_TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

const unique = (paths: string[]) => [...new Set(paths)];

/** A `host:port` as compared by the request filter: lower case, an IPv6 host without brackets. */
const hostKey = (host: string, port: number | string) => `${host.toLowerCase().replace(/^\[(.*)\]$/, "$1")}:${port}`;

/** `host:port` entries (as mcpHosts spells them) as hostKey keys. */
function hostKeys(hosts: Iterable<string>): Set<string> {
	const keys = new Set<string>();
	for (const h of hosts) {
		const i = h.lastIndexOf(":");
		if (i > 0) keys.add(hostKey(h.slice(0, i), h.slice(i + 1)));
	}
	return keys;
}

/** The GitHub filter, letting requests to the host's MCP servers through untouched: srt hands every proxied request it
 *  sees (plain HTTP, and HTTPS it terminates) to the one filter, and the GitHub filter refuses other hosts. `hosts` is
 *  read at each request, so hosts added after the sandbox was set up count too. */
export function mcpOrGithubFilter(hosts: () => Iterable<string>): FilterRequestCallback {
	return async (request, info) => {
		const target = info?.target;
		if (target && hostKeys(hosts()).has(hostKey(target.host, target.port))) return { action: "allow" };
		return filterGithubRequest(request, info);
	};
}

/** The sandbox for an agy whose workspace is `cwd`. Only `filesystem` differs between workspaces; the rest (network,
 *  PTYs, mach services) is fixed when the sandbox is first set up. `hosts`: extra `host:port` entries (see mcpHosts) to
 *  allow; `liveHosts`, when given, is what the request filter reads instead of `hosts`, so it can grow later. */
export function sandboxConfig(cwd: string, opts: { github?: boolean; home?: string; temp?: string; agent?: AcpAgent; hosts?: string[]; liveHosts?: () => Iterable<string> } = {}): SandboxRuntimeConfig {
	const { github = false, home = homedir(), temp = tmpdir(), agent = "agy", hosts = [] } = opts;
	const base = [...AGY_HOSTS, ...hosts];
	const filterRequest = hosts.length || opts.liveHosts ? mcpOrGithubFilter(opts.liveHosts ?? (() => hosts)) : filterGithubRequest;
	return {
		allowPty: true, // agy runs each command in a PTY.
		network: {
			// GitHub on 443 only: an unported entry admits every port, and srt carries git's SSH (port 22) through the proxy
			// as an opaque tunnel the request filter never sees, so a push over SSH would get through.
			allowedDomains: github ? [...base, ...GITHUB_HOSTS.map((h) => `${h}:443`)] : base,
			deniedDomains: [],
			// agy's language server listens on 127.0.0.1 (macOS; Linux gives the sandbox its own loopback).
			allowLocalBinding: true,
			allowMachLookup: MACH_SERVICES,
			// agy's Google traffic stays an opaque tunnel; only GitHub is terminated, so the filter sees its requests.
			...(github ? { tlsTerminate: { excludeDomains: AGY_HOSTS }, filterRequest } : {}),
		},
		// The real token is masked: the sandboxed process sees a sentinel that the proxy swaps back for GitHub hosts only.
		// A variable absent from the host's environment is skipped by srt.
		...(github ? { credentials: { envVars: GITHUB_TOKEN_VARS.map((name) => ({ name, mode: "mask" as const, injectHosts: GITHUB_TOKEN_HOSTS })) } } : {}),
		filesystem: {
			denyRead: unique([...secretPaths(), ghHostsFile(home), ...keychains(home)].flatMap(both)),
			allowWrite: unique(writablePaths(home, temp, agent)),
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
/** The GitHub token found on the host when the sandbox was set up, if any. Never logged. */
let githubToken: string | undefined;
let githubOn = false;
/** Every extra host (see mcpHosts) any wrap has asked for so far. srt's network config is fixed per process, so the
 *  union is pushed with updateConfig whenever it grows. */
const extraHosts = new Set<string>();
let appliedHosts = 0;

/** The host's GitHub token: GH_TOKEN, GITHUB_TOKEN, or what `gh auth token` prints. */
function findGithubToken(): string | undefined {
	const fromEnv = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
	if (fromEnv) return fromEnv;
	if (!Bun.which("gh")) return undefined;
	try {
		const out = Bun.spawnSync(["gh", "auth", "token"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
		return out.exitCode === 0 ? out.stdout.toString().trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

function initialize(cwd: string): Promise<void> {
	return (ready ??= (async () => {
		const github = githubSupported();
		if (!github && process.env.OUROBOROS_DEBUG) console.error(`[agy sandbox] GitHub stays blocked: TLS termination needs Bun 1.4 or later (this is Bun ${Bun.version})`);
		if (github) githubToken = findGithubToken();
		// A snapshot: hosts a concurrent wrap adds meanwhile are applied by its updateConfig.
		const hosts = [...extraHosts];
		await SandboxManager.initialize(sandboxConfig(cwd, { github, hosts, liveHosts: () => extraHosts }), async ({ host }) => {
			if (process.env.OUROBOROS_DEBUG) console.error(`[agy sandbox] denied network access to ${host}`);
			return false;
		});
		githubOn = github;
		appliedHosts = hosts.length;
	})().catch((e) => {
		ready = undefined;
		throw e;
	}));
}

/** `host:port` network entries for the http and sse servers among ACP `mcpServers` (stdio and unparsable URLs are skipped;
 *  the port defaults from the scheme). Pass them to wrapAgy's `hosts` so the sandboxed agent can reach those servers.
 *  This is a deliberate, host-chosen opening: secretPaths explains why the sandbox otherwise shouldn't reach local
 *  servers, but an MCP server the host registered is meant to be called.
 *
 *  Loopback (checked on macOS Seatbelt, agy 1.5.31, a Bun.serve MCP server on 127.0.0.1): srt sets NO_PROXY=localhost,
 *  127.0.0.1,::1,private ranges, so agy connects directly, and allowLocalBinding lets Seatbelt allow it. The server was
 *  reached (initialize, tools/list, tools/call) both with and without its host:port in allowedDomains, and nothing was
 *  denied. The entry matters for non-loopback hosts, which go through the filtering proxy. On Linux, bwrap gives the
 *  sandbox its own network namespace, so the host's 127.0.0.1 is not reachable at all there; srt bridges only its
 *  proxy in. Not testable here: expect an MCP server on loopback to be unreachable under bwrap unless it listens
 *  on a non-loopback address the proxy allows (and 10/8, 172.16/12, 192.168/16 are in NO_PROXY, so those would fail
 *  too: use a public or hostname address). */
export function mcpHosts(servers: { type?: string; url?: string }[]): string[] {
	const out = new Set<string>();
	for (const s of servers) {
		if ((s.type !== "http" && s.type !== "sse") || !s.url) continue;
		try {
			const u = new URL(s.url);
			if (u.protocol !== "http:" && u.protocol !== "https:") continue;
			const port = u.port || (u.protocol === "https:" ? "443" : "80");
			// URL keeps IPv6 hostnames bracketed, which is also how srt's allowlist spells them.
			out.add(`${u.hostname}:${port}`);
		} catch {}
	}
	return [...out];
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Wraps run one at a time: srt reads the token from process.env while wrapping, which is borrowed meanwhile. */
let wrapQueue: Promise<unknown> = Promise.resolve();

/**
 * `cmd` (the agy argv) wrapped in the read-only sandbox for `cwd`, with the environment to run it in, `github` (whether
 * the sandbox can read GitHub), and `cleanup`, to call once when the process has exited or will not be started (on
 * Linux it releases what bwrap left behind).
 */
export async function wrapAgy(cmd: string[], cwd: string, agent: AcpAgent = "agy", opts: { hosts?: string[] } = {}): Promise<{ argv: string[]; env: NodeJS.ProcessEnv; github: boolean; cleanup: () => void }> {
	// bwrap skips a read deny whose path doesn't exist yet, and the app creates these only when it first saves.
	if (process.platform === "linux") for (const dir of [appHome(), sessionsDir()]) mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const h of opts.hosts ?? []) extraHosts.add(h);
	await initialize(cwd);
	const github = githubOn;
	if (extraHosts.size > appliedHosts) {
		const hosts = [...extraHosts];
		SandboxManager.updateConfig(sandboxConfig(cwd, { github, hosts, liveHosts: () => extraHosts }));
		appliedHosts = hosts.length;
	}
	const { filesystem } = sandboxConfig(cwd, { github, agent });
	// srt points TMPDIR at /tmp/claude, which may not exist; the usual temp dir is writable.
	// gh refuses to start when its config (hosts.yml, read-denied) can't be read, so inside the sandbox it gets an empty
	// config dir of its own; it then takes the masked GH_TOKEN, or reads GitHub unauthenticated.
	const ghConfig = join(tmpdir(), "ouroboros-agy-gh");
	mkdirSync(ghConfig, { recursive: true, mode: 0o700 });
	const command = `TMPDIR=${quote(tmpdir())} GH_CONFIG_DIR=${quote(ghConfig)} ${cmd.map(quote).join(" ")}`;
	const token = github ? githubToken : undefined;
	const result = wrapQueue.then(async () => {
		// srt masks a token by reading its real value from process.env during the wrap, so lend it the one we found for
		// the variables that are unset or empty, and restore them right after. Without a token an empty one is hidden, or
		// srt would mask "" and gh would send nothing but the sentinel's empty value.
		const saved = GITHUB_TOKEN_VARS.map((name) => [name, process.env[name]] as const);
		for (const [name, value] of saved) {
			if (token && !value) process.env[name] = token;
			else if (!token && value === "") delete process.env[name];
		}
		try {
			return await SandboxManager.wrapWithSandboxArgv(command, undefined, { filesystem }, undefined, cwd);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
	wrapQueue = result.catch(() => {});
	const { argv, env } = await result;
	const outer: NodeJS.ProcessEnv = { ...process.env, ...env };
	// No real GitHub token reaches the sandbox: masked, srt's `env NAME=sentinel` in argv sets the names; otherwise
	// (Bun < 1.4) GitHub is unreachable and the token has no business there.
	for (const name of GITHUB_TOKEN_VARS) delete outer[name];
	let done = false;
	const cleanup = () => {
		if (done) return;
		done = true;
		SandboxManager.cleanupAfterCommand();
	};
	return { argv, env: outer, github, cleanup };
}
