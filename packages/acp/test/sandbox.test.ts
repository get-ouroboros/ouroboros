import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { agySandboxAvailable, sandboxConfig, wrapAgy } from "../src/sandbox.ts";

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
	const paths = sandboxConfig(root, "/home/u", "/no/such/tmp").filesystem!.allowWrite;
	expect(paths).toContain("/home/u/.gemini/antigravity-cli");
	expect(paths).toContain("/no/such/tmp");
	expect(paths).not.toContain("/home/u");
	expect(paths).not.toContain("/home/u/.gemini");
});

test("the network is limited to Google's hosts for agy", () => {
	const hosts = sandboxConfig(root).network.allowedDomains;
	expect(hosts).toContain("*.googleapis.com");
	expect(hosts.some((h) => h.includes("github"))).toBe(false);
});

test("the app's own files, which hold the page token, are unreadable", () => {
	const saved = { home: process.env.OUROBOROS_HOME, sessions: process.env.OUROBOROS_SESSIONS_DIR };
	process.env.OUROBOROS_HOME = join(root, "app");
	process.env.OUROBOROS_SESSIONS_DIR = join(root, "elsewhere");
	try {
		expect(sandboxConfig(root).filesystem!.denyRead).toEqual([join(root, "app"), join(root, "elsewhere"), join(root, "app", "settings.json")]);
	} finally {
		for (const [k, v] of [["OUROBOROS_HOME", saved.home], ["OUROBOROS_SESSIONS_DIR", saved.sessions]] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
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
	const script = `touch ${repo}/x; echo "workspace=$?"; touch "$TMPDIR/ok-$$" && echo "tmp=0" && rm "$TMPDIR/ok-$$"; curl -s -m 5 -o /dev/null https://example.com; echo "net=$?"; exec sleep 30`;
	const { argv, env, cleanup } = await wrapAgy(["/bin/sh", "-c", script], repo);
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
