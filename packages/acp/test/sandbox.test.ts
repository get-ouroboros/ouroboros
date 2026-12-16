import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { filterGithubRequest, GITHUB_HOSTS } from "../src/github.ts";
import { agySandboxAvailable, githubSupported, mcpHosts, sandboxConfig, wrapAgy } from "../src/sandbox.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-sandbox-")));
afterAll(async () => {
	await SandboxManager.reset();
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	const r = Bun.spawnSync(["git", "-c", "user.email=a@b", "-c", "user.name=x", ...args], { cwd, stderr: "pipe" });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

const denyWrite = (cwd: string) => sandboxConfig(cwd).filesystem!.denyWrite as string[];

test("the workspace and its git dir are write-protected", () => {
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q");
	expect(denyWrite(repo)).toEqual([repo, join(repo, ".git")]);
});

test("a worktree's shared git dir outside the workspace is protected too", () => {
	const repo = join(root, "main");
	mkdirSync(repo);
	git(repo, "init", "-q");
	git(repo, "commit", "-q", "--allow-empty", "-m", "i");
	const tree = join(root, "tree");
	git(repo, "worktree", "add", "-q", tree);
	const denied = denyWrite(tree);
	expect(denied).toContain(tree);
	expect(denied).toContain(join(repo, ".git"));
	expect(denied.some((p) => p.startsWith(join(repo, ".git", "worktrees")))).toBe(true);
});

test("outside a git repository only the workspace is protected", () => {
	const dir = join(root, "plain");
	mkdirSync(dir);
	expect(denyWrite(dir)).toEqual([dir]);
});

test("a symlinked workspace is protected by its real path too", () => {
	const dir = join(root, "target");
	mkdirSync(dir);
	const link = join(root, "link");
	symlinkSync(dir, link);
	expect(denyWrite(link)).toEqual([link, dir]);
});

test("writes go to agy's state and temp dirs only; a missing temp dir is kept as given", () => {
	const paths = sandboxConfig(root, { home: "/home/u", temp: "/no/such/tmp" }).filesystem!.allowWrite;
	expect(paths).toContain("/home/u/.gemini/antigravity-cli");
	expect(paths).toContain("/no/such/tmp");
	expect(paths).not.toContain("/home/u");
	expect(paths).not.toContain("/home/u/.gemini");
});

test("for OpenCode, writes go to its data, state and cache dirs and temp, not its config dir or agy's state", () => {
	const saved = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].map((k) => [k, process.env[k]] as const);
	for (const [k] of saved) delete process.env[k];
	try {
		const paths = sandboxConfig(root, { home: "/home/u", temp: "/no/such/tmp", agent: "opencode" }).filesystem!.allowWrite;
		expect(paths).toEqual(expect.arrayContaining(["/home/u/.local/share/opencode", "/home/u/.local/state/opencode", "/home/u/.cache/opencode", "/no/such/tmp"]));
		expect(paths).not.toContain("/home/u/.config/opencode");
		expect(paths).not.toContain("/home/u/.gemini/antigravity-cli");
		process.env.XDG_DATA_HOME = "/x/data";
		expect(sandboxConfig(root, { home: "/home/u", agent: "opencode" }).filesystem!.allowWrite).toContain("/x/data/opencode");
		expect(sandboxConfig(root, { home: "/home/u", agent: "opencode" }).filesystem!.denyWrite).toContain(root);
	} finally {
		for (const [k, v] of saved) if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

test("OpenCode reaches the same Google hosts as agy, and nothing else", () => {
	expect(sandboxConfig(root, { agent: "opencode" }).network.allowedDomains).toEqual(sandboxConfig(root).network.allowedDomains);
});

test("the network is limited to Google's hosts for agy", () => {
	const hosts = sandboxConfig(root).network.allowedDomains;
	expect(hosts).toContain("*.googleapis.com");
	expect(hosts.some((h) => h.includes("github"))).toBe(false);
	const net = sandboxConfig(root).network;
	expect(net.tlsTerminate).toBeUndefined();
	expect(net.filterRequest).toBeUndefined();
	expect(sandboxConfig(root).credentials).toBeUndefined();
});

test("mcpHosts lists host:port for http and sse servers, defaulting the port from the scheme", () => {
	expect(
		mcpHosts([
			{ type: "http", url: "http://127.0.0.1:4100/mcp" },
			{ type: "sse", url: "https://mcp.example.com/sse" },
			{ type: "http", url: "http://localhost/mcp" },
			{ type: "http", url: "http://127.0.0.1:4100/other" },
			{ url: "http://stdio-has-no-type:1/" },
			{ type: "http", url: "not a url" },
			{ type: "http" },
			{ type: "http", url: "ftp://x/y" },
		]),
	).toEqual(["127.0.0.1:4100", "mcp.example.com:443", "localhost:80"]);
});

test("extra hosts join the network allowlist, with and without GitHub", () => {
	expect(sandboxConfig(root, { hosts: ["127.0.0.1:4100"] }).network.allowedDomains).toEqual(["*.googleapis.com", "accounts.google.com", "127.0.0.1:4100"]);
	const gh = sandboxConfig(root, { github: true, hosts: ["x.example:443"] });
	expect(gh.network.allowedDomains).toContain("x.example:443");
	expect(gh.network.allowedDomains).toContain("github.com:443");
	expect(gh.network.tlsTerminate).toEqual({ excludeDomains: ["*.googleapis.com", "accounts.google.com"] });
	expect(sandboxConfig(root).network.allowedDomains).toEqual(["*.googleapis.com", "accounts.google.com"]);
});

test("with GitHub on, the request filter lets the MCP hosts through and still refuses other hosts", async () => {
	const filter = sandboxConfig(root, { github: true, hosts: ["tutor.example.com:8443", "[::1]:4100"] }).network.filterRequest!;
	const ask = (url: string, host: string, port: number, method = "POST") =>
		filter(new Request(url, { method, body: method === "POST" ? "{}" : undefined }), { target: { host, port }, requestTarget: new URL(url).pathname });
	expect((await ask("https://tutor.example.com:8443/mcp", "Tutor.Example.com", 8443)).action).toBe("allow");
	expect((await ask("http://[::1]:4100/mcp", "::1", 4100)).action).toBe("allow");
	expect((await ask("https://tutor.example.com:9000/mcp", "tutor.example.com", 9000)).action).toBe("deny");
	expect((await ask("https://other.example.com/mcp", "other.example.com", 443, "GET")).action).toBe("deny");
	// GitHub reads still go through the GitHub filter.
	expect((await ask("https://api.github.com/repos/a/b", "api.github.com", 443, "GET")).action).toBe("allow");
	expect(sandboxConfig(root, { github: true }).network.filterRequest).toBe(filterGithubRequest);
});

test("a live host list is read at each request", async () => {
	const live = new Set<string>();
	const filter = sandboxConfig(root, { github: true, liveHosts: () => live }).network.filterRequest!;
	const ask = () => filter(new Request("http://mcp.example:80/mcp", { method: "POST", body: "{}" }), { target: { host: "mcp.example", port: 80 }, requestTarget: "/mcp" });
	expect((await ask()).action).toBe("deny");
	live.add("mcp.example:80");
	expect((await ask()).action).toBe("allow");
});

test("GitHub needs a runtime that can terminate TLS: Bun 1.4 or later", () => {
	for (const v of ["1.3.9", "1.3.13", "0.9.0"]) expect(githubSupported(v)).toBe(false);
	for (const v of ["1.4.0", "1.4.5", "2.0.0", "1.10.0"]) expect(githubSupported(v)).toBe(true);
});

test("with GitHub on, its hosts are allowed through a filtering proxy that masks the token", () => {
	const cfg = sandboxConfig(root, { github: true });
	for (const h of ["*.googleapis.com", "accounts.google.com"]) expect(cfg.network.allowedDomains).toContain(h);
	// GitHub on 443 only, so git's SSH (port 22), an opaque tunnel the filter never sees, can't push.
	for (const h of GITHUB_HOSTS) {
		expect(cfg.network.allowedDomains).toContain(`${h}:443`);
		expect(cfg.network.allowedDomains).not.toContain(h);
	}
	expect(cfg.network.tlsTerminate).toEqual({ excludeDomains: ["*.googleapis.com", "accounts.google.com"] });
	expect(cfg.network.filterRequest).toBe(filterGithubRequest);
	expect(cfg.network.refuseOpaqueTunnels).toBeUndefined();
	expect(cfg.credentials?.envVars).toEqual(["GH_TOKEN", "GITHUB_TOKEN"].map((name) => ({ name, mode: "mask", injectHosts: ["api.github.com", "github.com"] })));
});

const set = (k: "GH_CONFIG_DIR" | "XDG_CONFIG_HOME", v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
const deny = (github: boolean) => sandboxConfig(root, { github, home: "/home/u" }).filesystem!.denyRead as string[];

test("gh's plaintext token file is unreadable, wherever gh keeps it", () => {
	const saved = { dir: process.env.GH_CONFIG_DIR, xdg: process.env.XDG_CONFIG_HOME };
	try {
		set("GH_CONFIG_DIR", undefined);
		set("XDG_CONFIG_HOME", undefined);
		for (const github of [false, true]) expect(deny(github)).toContain("/home/u/.config/gh/hosts.yml");
		set("XDG_CONFIG_HOME", "/xdg");
		for (const github of [false, true]) expect(deny(github)).toContain("/xdg/gh/hosts.yml");
		set("GH_CONFIG_DIR", "/ghcfg");
		for (const github of [false, true]) {
			expect(deny(github)).toContain("/ghcfg/hosts.yml");
			expect(deny(github)).not.toContain("/xdg/gh/hosts.yml");
		}
	} finally {
		set("GH_CONFIG_DIR", saved.dir);
		set("XDG_CONFIG_HOME", saved.xdg);
	}
});

test("on macOS the keychains are unreadable, so the security server has nothing to hand out", () => {
	for (const github of [false, true]) {
		if (process.platform === "darwin") expect(deny(github)).toContain("/home/u/Library/Keychains");
		else expect(deny(github)).not.toContain("/home/u/Library/Keychains");
	}
});

test("the app's own files, which hold the page token, are unreadable", () => {
	const saved = { home: process.env.OUROBOROS_HOME, sessions: process.env.OUROBOROS_SESSIONS_DIR };
	const gh = { dir: process.env.GH_CONFIG_DIR, xdg: process.env.XDG_CONFIG_HOME };
	delete process.env.GH_CONFIG_DIR;
	delete process.env.XDG_CONFIG_HOME;
	process.env.OUROBOROS_HOME = join(root, "app");
	process.env.OUROBOROS_SESSIONS_DIR = join(root, "elsewhere");
	try {
		expect(sandboxConfig(root, { home: "/home/u" }).filesystem!.denyRead).toEqual([join(root, "app"), join(root, "elsewhere"), join(root, "app", "settings.json"), "/home/u/.config/gh/hosts.yml", ...(process.platform === "darwin" ? ["/home/u/Library/Keychains"] : [])]);
	} finally {
		for (const [k, v] of [["OUROBOROS_HOME", saved.home], ["OUROBOROS_SESSIONS_DIR", saved.sessions]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		for (const [k, v] of [["GH_CONFIG_DIR", gh.dir], ["XDG_CONFIG_HOME", gh.xdg]] as const) {
			if (v !== undefined) process.env[k] = v;
		}
	}
});

test("on macOS the sandbox is available where sandbox-exec is", () => {
	if (process.platform === "darwin") expect(agySandboxAvailable()).toBe(existsSync("/usr/bin/sandbox-exec"));
	else expect(typeof agySandboxAvailable()).toBe("boolean");
});

test.skipIf(!agySandboxAvailable())("a wrapped command can't write the workspace or reach the network, and is the process itself", async () => {
	const repo = join(root, "wrapped");
	mkdirSync(repo);
	git(repo, "init", "-q");
	const script = `echo "ghcfg=$GH_CONFIG_DIR"; echo "token=$GH_TOKEN$GITHUB_TOKEN."; touch ${repo}/x; echo "workspace=$?"; touch "$TMPDIR/ok-$$" && echo "tmp=0" && rm "$TMPDIR/ok-$$"; curl -s -m 5 -o /dev/null https://example.com; echo "net=$?"; exec sleep 30`;
	// A token in the host's environment stays out of the sandbox (masked where GitHub is on, absent where it is off).
	const saved = process.env.GH_TOKEN;
	process.env.GH_TOKEN = "host-secret-token";
	let wrapped: Awaited<ReturnType<typeof wrapAgy>>;
	try {
		wrapped = await wrapAgy(["/bin/sh", "-c", script], repo);
	} finally {
		if (saved === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = saved;
	}
	const { argv, env, cleanup } = wrapped;
	expect(env.GH_TOKEN).toBeUndefined();
	expect(env.GITHUB_TOKEN).toBeUndefined();
	const proc = Bun.spawn(argv, { cwd: repo, env, stdout: "pipe", stderr: "ignore" });
	try {
		const reader = proc.stdout.getReader();
		let out = "";
		while (!out.includes("net=")) {
			const { value, done } = await reader.read();
			if (done) break;
			out += new TextDecoder().decode(value);
		}
		expect(out).toContain("tmp=0");
		expect(out).toContain("token=");
		expect(out).not.toContain("host-secret-token");
		// gh, whose own config is read-denied, gets an empty one.
		expect(out).toContain(`ghcfg=${join(tmpdir(), "ouroboros-agy-gh")}`);
		expect(out).not.toContain("workspace=0");
		expect(out).not.toContain("net=0");
		expect(existsSync(join(repo, "x"))).toBe(false);
		// The wrapper execs on macOS, so killing proc ends the command (backend.ts relies on it).
		if (process.platform === "darwin") {
			await Bun.sleep(200);
			const comm = Bun.spawnSync(["ps", "-o", "comm=", "-p", String(proc.pid)]).stdout.toString().trim();
			expect(comm).toEndWith("sleep");
		}
	} finally {
		proc.kill();
		await proc.exited;
		cleanup();
	}
}, 30_000);
