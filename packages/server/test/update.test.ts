import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { autoCheckEnabled, availableFrom, compareVersions, downloadAndReplace, noUpdateCheckVar, parseRelease, sourceUpdate, Updater, type GitRunner, type Release } from "../src/update.ts";

const REPO = "get-ouroboros/ouroboros";
const HINT = "git pull, then restart";

const dirs: string[] = [];
const servers: { stop(close?: boolean): void }[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "update-test-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true);
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("compareVersions orders x.y.z and sorts prereleases below the release", () => {
	expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
	expect(compareVersions("0.1.1", "0.1.1")).toBe(0);
	expect(compareVersions("v1.0.0", "0.99.99")).toBeGreaterThan(0);
	expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
	expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
	expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
	expect(compareVersions("1.0.0-alpha", "1.0.0-1")).toBeGreaterThan(0);
	expect(compareVersions("1.0", "1.0.0")).toBe(0);
});

const digest = "a".repeat(64);
const releaseJson = (over: object = {}) => ({
	tag_name: "v0.21.0",
	html_url: "https://github.com/get-ouroboros/ouroboros/releases/tag/v0.21.0",
	assets: [
		{ name: "ouroboros-v0.21.0-darwin-arm64.tar.gz", browser_download_url: "https://example.test/a.tgz", size: 12, digest: `sha256:${digest}` },
		{ name: "ouroboros-v0.21.0-darwin-arm64.tar.gz.sha256", browser_download_url: "https://example.test/a.sha", size: 1 },
	],
	...over,
});

const writable = () => true;
const branchGone: GitRunner = async (args) => (args[0] === "rev-parse" ? { code: 0, out: "origin/main", err: "" } : { code: 0, out: "", err: "" });
const gitOffline: GitRunner = async (args) => (args[0] === "rev-parse" ? { code: 0, out: "origin/main", err: "" } : { code: 128, out: "", err: "fatal: unable to access" });

test("parseRelease picks the asset for the platform and reads its digest", () => {
	const r = parseRelease(releaseJson(), "ouroboros", "darwin", "arm64")!;
	expect(r.version).toBe("0.21.0");
	expect(r.asset).toEqual({ name: "ouroboros-v0.21.0-darwin-arm64.tar.gz", url: "https://example.test/a.tgz", size: 12, sha256: digest });
	expect(parseRelease(releaseJson(), "ouroboros", "linux", "x64")!.asset).toBeUndefined();
	expect(parseRelease({}, "ouroboros", "darwin", "arm64")).toBeUndefined();
});

test("availableFrom: newer only, installable only with an asset, a digest and a writable directory", () => {
	const rel = parseRelease(releaseJson(), "ouroboros", "darwin", "arm64")!;
	expect(availableFrom(rel, "0.21.0", "/bin", REPO, writable)).toBeUndefined();
	expect(availableFrom(rel, "0.22.0", "/bin", REPO, writable)).toBeUndefined();
	expect(availableFrom(undefined, "0.1.0", "/bin", REPO, writable)).toBeUndefined();
	expect(availableFrom(rel, "0.20.0", "/bin", REPO, writable)).toMatchObject({ version: "0.21.0", installable: true });
	const noWrite = availableFrom(rel, "0.20.0", "/opt/bin", REPO, () => false)!;
	expect(noWrite.installable).toBe(false);
	expect(noWrite.hint).toContain("/opt/bin");
	const noAsset: Release = { ...rel, asset: undefined };
	expect(availableFrom(noAsset, "0.20.0", "/bin", REPO, writable, "darwin", "x64")!.hint).toContain("darwin-x64");
	const noDigest: Release = { ...rel, asset: { ...rel.asset!, sha256: undefined } };
	expect(availableFrom(noDigest, "0.20.0", "/bin", REPO, writable)!.installable).toBe(false);
});

test("sourceUpdate compares the upstream commit with HEAD without fetching", async () => {
	const sha = "b".repeat(40);
	const run = (known: number, anc: number): { git: GitRunner; calls: string[][] } => {
		const calls: string[][] = [];
		const git: GitRunner = async (args) => {
			calls.push(args);
			if (args[0] === "rev-parse") return { code: 0, out: "origin/main", err: "" };
			if (args[0] === "ls-remote") return { code: 0, out: `${sha}\trefs/heads/main`, err: "" };
			if (args[0] === "cat-file") return { code: known, out: "", err: "" };
			return { code: anc, out: "", err: "" };
		};
		return { git, calls };
	};
	const behind = run(0, 1);
	expect(await sourceUpdate("/r", REPO, HINT, behind.git)).toMatchObject({ version: "origin/main", installable: false });
	expect(behind.calls.some((c) => c[0] === "fetch")).toBe(false);
	expect(behind.calls).toContainEqual(["ls-remote", "origin", "refs/heads/main"]);
	expect(await sourceUpdate("/r", REPO, HINT, run(1, 0).git)).toMatchObject({ version: "origin/main" });
	expect(await sourceUpdate("/r", REPO, HINT, run(0, 0).git)).toBeUndefined();
	expect(await sourceUpdate("/r", REPO, HINT, run(0, 128).git)).toBeUndefined();
	expect(await sourceUpdate("/r", REPO, HINT, async () => ({ code: 128, out: "", err: "" }))).toBeUndefined();
	// The branch is gone from the remote: ls-remote succeeds with no output.
	expect(await sourceUpdate("/r", REPO, HINT, branchGone)).toBeUndefined();
	// Offline: ls-remote fails, which is an error rather than "up to date".
	await expect(sourceUpdate("/r", REPO, HINT, gitOffline)).rejects.toThrow("unable to access");
	await expect(sourceUpdate("/r", REPO, HINT, async () => { throw new Error("no git"); })).rejects.toThrow("no git");
});

/** A tarball with an `ouroboros` shell script that prints `ouroboros <version>`, built with the system tar. */
async function tarball(dir: string, version: string, name = "fake.tar.gz") {
	const src = join(dir, "src");
	mkdirSync(src, { recursive: true });
	writeFileSync(join(src, "ouroboros"), `#!/bin/sh\necho "ouroboros ${version}"\n`);
	chmodSync(join(src, "ouroboros"), 0o755);
	const file = join(dir, name);
	await Bun.spawn(["tar", "-czf", file, "-C", src, "ouroboros"]).exited;
	return new Uint8Array(await Bun.file(file).arrayBuffer());
}
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

async function setup(version = "9.9.9") {
	const dir = tmp();
	const bytes = await tarball(dir, version);
	const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
	servers.push(server);
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const target = join(bin, "ouroboros");
	writeFileSync(target, "old");
	const asset = { name: "fake.tar.gz", url: `http://127.0.0.1:${server.port}/fake.tar.gz`, size: bytes.length, sha256: sha(bytes) };
	return { bin, target, asset, bytes };
}

test("downloadAndReplace installs a verified download over the target and cleans up", async () => {
	const { bin, target, asset } = await setup();
	const progress: number[] = [];
	await downloadAndReplace({ executable: "ouroboros", asset, version: "9.9.9", target, onProgress: (r) => progress.push(r) });
	expect(readFileSync(target, "utf8")).toContain("ouroboros 9.9.9");
	expect(progress.at(-1)).toBe(asset.size);
	expect(readdirSync(bin)).toEqual(["ouroboros"]);
});

test("downloadAndReplace rejects a bad digest, a wrong size or a wrong version and leaves the target alone", async () => {
	const { bin, target, asset } = await setup();
	await expect(downloadAndReplace({ executable: "ouroboros", asset: { ...asset, sha256: "0".repeat(64) }, version: "9.9.9", target })).rejects.toThrow(/SHA-256/);
	await expect(downloadAndReplace({ executable: "ouroboros", asset: { ...asset, size: asset.size + 1 }, version: "9.9.9", target })).rejects.toThrow(/bytes/);
	await expect(downloadAndReplace({ executable: "ouroboros", asset, version: "1.2.3", target })).rejects.toThrow(/version 1.2.3/);
	expect(readFileSync(target, "utf8")).toBe("old");
	expect(readdirSync(bin)).toEqual(["ouroboros"]);
});

test("Updater.check reports the release and shares concurrent checks", async () => {
	let calls = 0;
	const fetchFn = (async (url: string, init: RequestInit) => {
		calls++;
		expect(url).toBe("https://api.github.com/repos/get-ouroboros/ouroboros/releases/latest");
		expect((init.headers as Record<string, string>)["User-Agent"]).toBe("ouroboros/0.20.0");
		return Response.json(releaseJson());
	}) as unknown as typeof fetch;
	const dir = tmp();
	const u = new Updater({ repo: REPO, asset: "ouroboros", mode: "binary", current: "0.20.0", restart: async () => {}, fetch: fetchFn, target: join(dir, "ouroboros") });
	const seen: boolean[] = [];
	u.subscribe((s) => seen.push(!!s.checking));
	await Promise.all([u.check(), u.check()]);
	expect(calls).toBe(1);
	expect(seen).toContain(true);
	const s = u.get();
	expect(s.checking).toBeUndefined();
	expect(s.checkedAt).toBeNumber();
	expect(s.available?.version).toBe("0.21.0");
	// The asset for this machine is absent from the fake release unless it is darwin-arm64.
	expect(s.available?.installable).toBe(process.platform === "darwin" && process.arch === "arm64");
});

test("Updater.check surfaces a failed request and install refuses without an installable update", async () => {
	const fetchFn = (async () => new Response("no", { status: 500, statusText: "Server Error" })) as unknown as typeof fetch;
	const u = new Updater({ repo: REPO, asset: "ouroboros", mode: "binary", current: "0.20.0", restart: async () => {}, fetch: fetchFn });
	await u.check();
	expect(u.get().error).toContain("500");
	await expect(u.install()).rejects.toThrow();
	const source = new Updater({ repo: REPO, asset: "ouroboros", mode: "source", current: "0.20.0", restart: async () => {}, git: async () => ({ code: 1, out: "", err: "" }) });
	await source.check();
	expect(source.get().error).toBeUndefined();
	const offline = new Updater({ repo: REPO, asset: "ouroboros", mode: "source", current: "0.20.0", restart: async () => {}, git: async (a) => (a[0] === "rev-parse" ? { code: 0, out: "origin/main", err: "" } : { code: 128, out: "", err: "offline" }) });
	await offline.check();
	expect(offline.get().error).toContain("offline");
	await expect(source.install()).rejects.toThrow(/git/);
});

test("Updater.install downloads, replaces the target and restarts; a failure sets error", async () => {
	const { target, asset } = await setup();
	let restarted = 0;
	const json = (a: typeof asset) => releaseJson({ tag_name: "v9.9.9", assets: [{ name: `ouroboros-v9.9.9-${process.platform}-${process.arch}.tar.gz`, browser_download_url: a.url, size: a.size, digest: `sha256:${a.sha256}` }] });
	const make = (a: typeof asset) =>
		new Updater({
			repo: REPO,
			asset: "ouroboros",
			mode: "binary",
			current: "0.20.0",
			restart: async () => void restarted++,
			target,
			fetch: ((url: string) => (url.includes("api.github.com") ? Response.json(json(a)) : fetch(url))) as unknown as typeof fetch,
		});
	const bad = make({ ...asset, sha256: "0".repeat(64) });
	await bad.check();
	expect(bad.get().available?.installable).toBe(true);
	// A subscriber told of the failure can already check or retry.
	let installingOnFailure: boolean | undefined;
	bad.subscribe((s) => s.error && (installingOnFailure = bad.installing));
	await bad.install();
	expect(installingOnFailure).toBe(false);
	expect(bad.installing).toBe(false);
	expect(bad.get().installing).toBeUndefined();
	expect(bad.get().error).toContain("Update failed");
	expect(bad.get().available).toBeDefined();
	expect(restarted).toBe(0);
	const good = make(asset);
	await good.check();
	await good.install();
	expect(restarted).toBe(1);
	expect(good.get().installing?.phase).toBe("restarting");
	expect(readFileSync(target, "utf8")).toContain("ouroboros 9.9.9");
});

test("downloadAndReplace fails a stalled download", async () => {
	const { bin, target, asset } = await setup();
	const stalled = (async (_url: string, init: RequestInit) =>
		new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); init.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); } }))) as unknown as typeof fetch;
	await expect(downloadAndReplace({ executable: "ouroboros", asset, version: "9.9.9", target, fetch: stalled, stallTimeoutMs: 100 })).rejects.toThrow(/stalled/);
	expect(readdirSync(bin)).toEqual(["ouroboros"]);
});

test("Updater.check during an install leaves the status and asset alone and restart gets the version", async () => {
	const { target, asset } = await setup();
	const json = (v: string, a: typeof asset) => releaseJson({ tag_name: `v${v}`, assets: [{ name: `ouroboros-v${v}-${process.platform}-${process.arch}.tar.gz`, browser_download_url: a.url, size: a.size, digest: `sha256:${a.sha256}` }] });
	let release = "9.9.9";
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	let restarted: string | undefined;
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: "binary",
		current: "0.20.0",
		restart: async (v) => void (restarted = v),
		target,
		fetch: (async (url: string) => {
			if (url.includes("api.github.com")) return Response.json(json(release, asset));
			await hold;
			return fetch(url);
		}) as unknown as typeof fetch,
	});
	await u.check();
	const installing = u.install();
	release = "10.0.0";
	await u.check();
	expect(u.get().available?.version).toBe("9.9.9");
	gate();
	await installing;
	expect(restarted).toBe("9.9.9");
	expect(readFileSync(target, "utf8")).toContain("ouroboros 9.9.9");
});

test("Updater.installing is true while install waits for a check, and restart runs only after restartDelayMs", async () => {
	const { target, asset } = await setup();
	const json = releaseJson({ tag_name: "v9.9.9", assets: [{ name: `ouroboros-v9.9.9-${process.platform}-${process.arch}.tar.gz`, browser_download_url: asset.url, size: asset.size, digest: `sha256:${asset.sha256}` }] });
	let api = 0;
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	const events: string[] = [];
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: "binary",
		current: "0.20.0",
		restartDelayMs: 50,
		restart: async () => {
			restartAt = Date.now();
			events.push("restart");
		},
		target,
		fetch: (async (url: string) => {
			if (!url.includes("api.github.com")) return fetch(url);
			if (++api === 2) await hold;
			return Response.json(json);
		}) as unknown as typeof fetch,
	});
	let restartingAt = 0;
	let restartAt = 0;
	u.subscribe((s) => {
		if (s.installing?.phase !== "restarting" || restartingAt) return;
		restartingAt = Date.now();
		expect(events).toEqual([]);
		events.push("restarting");
	});
	await u.check();
	expect(u.installing).toBe(false);
	const checking = u.check();
	const installing = u.install();
	expect(u.installing).toBe(true);
	gate();
	await checking;
	await installing;
	expect(events).toEqual(["restarting", "restart"]);
	expect(restartAt - restartingAt).toBeGreaterThanOrEqual(45);
	expect(u.installing).toBe(true);
});

test("Updater.installing is false again when install rejects after waiting for a check", async () => {
	const { target, asset } = await setup();
	const json = (tag: string) => releaseJson({ tag_name: tag, assets: [{ name: `ouroboros-${tag}-${process.platform}-${process.arch}.tar.gz`, browser_download_url: asset.url, size: asset.size, digest: `sha256:${asset.sha256}` }] });
	let api = 0;
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: "binary",
		current: "0.20.0",
		restartDelayMs: 0,
		restart: async () => {},
		target,
		fetch: (async (url: string) => {
			if (!url.includes("api.github.com")) return fetch(url);
			// The second check finds nothing newer than the running version.
			if (++api === 2) await hold;
			return Response.json(json(api === 1 ? "v9.9.9" : "v0.20.0"));
		}) as unknown as typeof fetch,
	});
	await u.check();
	const checking = u.check();
	const installing = u.install();
	expect(u.installing).toBe(true);
	gate();
	await checking;
	await expect(installing).rejects.toThrow(/no update/);
	expect(u.installing).toBe(false);
});

const assetJson = (v: string, a: { url: string; size: number; sha256: string }, withAsset = true) =>
	releaseJson({ tag_name: `v${v}`, assets: withAsset ? [{ name: `ouroboros-v${v}-${process.platform}-${process.arch}.tar.gz`, browser_download_url: a.url, size: a.size, digest: `sha256:${a.sha256}` }] : [] });

async function autoSetup(over: { autoDownload?: boolean; mode?: "binary" | "source"; badDigest?: boolean; noAsset?: boolean; hold?: Promise<void>; apiHold?: Promise<void> } = {}) {
	const { target, asset } = await setup();
	const state = { release: "9.9.9", api: 0, downloads: 0, restarted: 0 };
	const a = over.badDigest ? { ...asset, sha256: "0".repeat(64) } : asset;
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: over.mode ?? "binary",
		current: "0.20.0",
		restartDelayMs: 0,
		restart: async () => void state.restarted++,
		target,
		autoDownload: over.autoDownload ?? true,
		git: async () => ({ code: 1, out: "", err: "" }),
		fetch: (async (url: string, init?: RequestInit) => {
			if (url.includes("api.github.com")) {
				state.api++;
				await over.apiHold;
				return Response.json(assetJson(state.release, a, !over.noAsset));
			}
			state.downloads++;
			await over.hold;
			return fetch(url, { signal: init?.signal });
		}) as unknown as typeof fetch,
	});
	return { u, target, state };
}

test("autoDownload off: a check does not download", async () => {
	const { u, target, state } = await autoSetup({ autoDownload: false });
	await u.check();
	expect(state.downloads).toBe(0);
	expect(readFileSync(target, "utf8")).toBe("old");
	expect(u.get().downloaded).toBeUndefined();
	expect(u.get().available?.version).toBe("9.9.9");
});

test("autoDownload: a check downloads in the background, replaces the target and does not restart", async () => {
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	const { u, target, state } = await autoSetup({ hold });
	const seen: string[] = [];
	u.subscribe((s) => s.installing && seen.push(s.installing.phase));
	await u.check();
	// check() is done while the download is still held open.
	expect(u.get().checking).toBeUndefined();
	expect(u.installing).toBe(true);
	expect(u.get().installing?.phase).toBe("downloading");
	expect(u.get().available?.version).toBe("9.9.9");
	// A check or install meanwhile is refused.
	const api = state.api;
	await u.check();
	expect(state.api).toBe(api);
	await expect(u.install()).rejects.toThrow(/already/);
	gate();
	while (u.installing) await Bun.sleep(10);
	const s = u.get();
	expect(s.downloaded).toBe("9.9.9");
	expect(s.available).toBeUndefined();
	expect(s.installing).toBeUndefined();
	expect(s.error).toBeUndefined();
	expect(seen).toContain("downloading");
	expect(seen).toContain("verifying");
	expect(state.restarted).toBe(0);
	expect(readFileSync(target, "utf8")).toContain("ouroboros 9.9.9");
	// The same release is not downloaded again; a newer one is.
	await u.check();
	await Bun.sleep(50);
	expect(state.downloads).toBe(1);
	expect(u.get().downloaded).toBe("9.9.9");
	expect(u.get().available).toBeUndefined();
	await expect(u.install()).rejects.toThrow(/no update/i);
});

test("autoDownload: a newer release replaces the downloaded one; a failed check keeps it", async () => {
	const { u, state } = await autoSetup();
	await u.check();
	while (u.installing) await Bun.sleep(10);
	expect(u.get().downloaded).toBe("9.9.9");
	state.release = "10.0.0";
	// The fake archive reports 9.9.9, so the newer download fails its version check: downloaded stays.
	await u.check();
	while (u.installing) await Bun.sleep(10);
	expect(state.downloads).toBe(2);
	expect(u.get().downloaded).toBe("9.9.9");
	expect(u.get().available?.version).toBe("10.0.0");
	expect(u.get().error).toContain("Update failed");
});

test("autoDownload: a newer release downloads and becomes `downloaded`", async () => {
	const { target, asset } = await setup("10.0.0");
	let release = "9.9.9";
	let downloads = 0;
	let apiDown = false;
	const first = await setup("9.9.9");
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: "binary",
		current: "0.20.0",
		restart: async () => {},
		target: first.target,
		autoDownload: true,
		fetch: (async (url: string) => {
			if (url.includes("api.github.com")) return apiDown ? new Response("no", { status: 500 }) : Response.json(assetJson(release, release === "9.9.9" ? first.asset : asset));
			downloads++;
			return fetch(url);
		}) as unknown as typeof fetch,
	});
	await u.check();
	while (u.installing) await Bun.sleep(10);
	expect(u.get().downloaded).toBe("9.9.9");
	release = "10.0.0";
	await u.check();
	while (u.installing) await Bun.sleep(10);
	expect(downloads).toBe(2);
	expect(u.get().downloaded).toBe("10.0.0");
	expect(readFileSync(first.target, "utf8")).toContain("ouroboros 10.0.0");
	expect(readFileSync(target, "utf8")).toBe("old");
	// A failed check does not clear it.
	apiDown = true;
	await u.check();
	expect(u.get().error).toContain("500");
	expect(u.get().downloaded).toBe("10.0.0");
});

test("autoDownload: a failed download sets error, keeps available and downloaded, and clears installing", async () => {
	const { u, target, state } = await autoSetup({ badDigest: true });
	await u.check();
	while (u.installing) await Bun.sleep(10);
	const s = u.get();
	expect(s.error).toContain("Update failed");
	expect(s.available?.version).toBe("9.9.9");
	expect(s.installing).toBeUndefined();
	expect(s.downloaded).toBeUndefined();
	expect(state.restarted).toBe(0);
	expect(readFileSync(target, "utf8")).toBe("old");
});

test("autoDownload: an install requested during a check downloads once and restarts", async () => {
	let gate!: () => void;
	const apiHold = new Promise<void>((r) => (gate = r));
	const { u, state } = await autoSetup({ apiHold });
	const checking = u.check();
	const installing = u.install();
	gate();
	await Promise.all([checking, installing]);
	expect(state.downloads).toBe(1);
	expect(state.restarted).toBe(1);
	expect(u.get().downloaded).toBeUndefined();
});

test("dispose: a check in flight neither publishes nor downloads, and later calls do nothing", async () => {
	let gate!: () => void;
	const apiHold = new Promise<void>((r) => (gate = r));
	const { u, state } = await autoSetup({ apiHold });
	const seen: unknown[] = [];
	u.subscribe((s) => seen.push(s));
	const checking = u.check();
	const before = seen.length;
	u.dispose();
	gate();
	await checking;
	expect(seen.length).toBe(before);
	expect(state.downloads).toBe(0);
	expect(u.get().installing).toBeUndefined();
	const api = state.api;
	await u.check();
	u.start();
	expect(state.api).toBe(api);
	await expect(u.install()).rejects.toThrow();
});

test("autoDownload: nothing is downloaded without an installable asset, nor in source mode", async () => {
	const none = await autoSetup({ noAsset: true });
	await none.u.check();
	expect(none.state.downloads).toBe(0);
	expect(none.u.get().available?.installable).toBe(false);
	expect(none.u.get().installing).toBeUndefined();
	const src = await autoSetup({ mode: "source" });
	await src.u.check();
	expect(src.state.api + src.state.downloads).toBe(0);
	expect(src.u.get().downloaded).toBeUndefined();
});

test("autoCheckEnabled", () => {
	expect(autoCheckEnabled("ouroboros", {})).toBe(true);
	expect(autoCheckEnabled("ouroboros", { OUROBOROS_NO_UPDATE_CHECK: "" })).toBe(true);
	expect(autoCheckEnabled("ouroboros", { OUROBOROS_NO_UPDATE_CHECK: "0" })).toBe(true);
	expect(autoCheckEnabled("ouroboros", { OUROBOROS_NO_UPDATE_CHECK: "1" })).toBe(false);
	expect(autoCheckEnabled("ouroboros", { OUROBOROS_NO_UPDATE_CHECK: "true" })).toBe(false);
});

test("Updater.install waits for a check in flight and installs what it found", async () => {
	const { target, asset } = await setup();
	const json = releaseJson({ tag_name: "v9.9.9", assets: [{ name: `ouroboros-v9.9.9-${process.platform}-${process.arch}.tar.gz`, browser_download_url: asset.url, size: asset.size, digest: `sha256:${asset.sha256}` }] });
	let api = 0;
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	let restarted: string | undefined;
	const u = new Updater({
		repo: REPO,
		asset: "ouroboros",
		mode: "binary",
		current: "0.20.0",
		restart: async (v) => void (restarted = v),
		target,
		fetch: (async (url: string) => {
			if (!url.includes("api.github.com")) return fetch(url);
			// The second check is held open while install() is requested.
			if (++api === 2) await hold;
			return Response.json(json);
		}) as unknown as typeof fetch,
	});
	await u.check();
	const checking = u.check();
	const installing = u.install();
	await expect(u.install()).rejects.toThrow(/already/);
	gate();
	await Promise.all([checking, installing]);
	expect(restarted).toBe("9.9.9");
	expect(u.get().error).toBeUndefined();
	// No check runs while the install is restarting.
	await u.check();
	expect(api).toBe(2);
});

test("Updater.start is idempotent and stop ends the automatic checks", () => {
	const u = new Updater({ repo: REPO, asset: "ouroboros", mode: "source", current: "0.20.0", restart: async () => {}, env: {} });
	const timers = () => (u as unknown as { timers: unknown[] }).timers.length;
	u.start();
	u.start();
	expect(timers()).toBe(2);
	u.stop();
	expect(timers()).toBe(0);
	const off = new Updater({ repo: REPO, asset: "ouroboros", mode: "source", current: "0.20.0", restart: async () => {}, env: { OUROBOROS_NO_UPDATE_CHECK: "1" } });
	off.start();
	expect((off as unknown as { timers: unknown[] }).timers.length).toBe(0);
});

test("asset, product and repo options name the archive, the executable, the User-Agent and the env var", async () => {
	const repo = "get-ouroboros/metalearn";
	expect(parseRelease(releaseJson({ tag_name: "v1.0.0", assets: [{ name: "metalearn-v1.0.0-darwin-arm64.tar.gz", browser_download_url: "https://example.test/m.tgz", digest: `sha256:${digest}` }] }), "metalearn", "darwin", "arm64")!.asset?.url).toBe("https://example.test/m.tgz");
	expect(parseRelease(releaseJson(), "metalearn", "darwin", "arm64")!.asset).toBeUndefined();
	expect(availableFrom({ version: "2.0.0" }, "1.0.0", "/bin", repo, writable, "darwin", "x64")!.hint).toContain(`https://github.com/${repo}/releases`);
	expect(await sourceUpdate("/r", repo, "pull it", async (a) => (a[0] === "rev-parse" ? { code: 0, out: "origin/main", err: "" } : a[0] === "ls-remote" ? { code: 0, out: `${"c".repeat(40)}\tx`, err: "" } : { code: 1, out: "", err: "" }))).toEqual({ version: "origin/main", url: `https://github.com/${repo}`, installable: false, hint: "pull it" });

	const seen: { url: string; ua: string }[] = [];
	const fetchFn = (async (url: string, init: RequestInit) => {
		seen.push({ url, ua: (init.headers as Record<string, string>)["User-Agent"]! });
		return Response.json(releaseJson({ tag_name: "v1.0.0", assets: [] }));
	}) as unknown as typeof fetch;
	const u = new Updater({ repo, asset: "metalearn", mode: "binary", current: "0.9.0", restart: async () => {}, fetch: fetchFn });
	await u.check();
	expect(seen).toEqual([{ url: "https://api.github.com/repos/get-ouroboros/metalearn/releases/latest", ua: "metalearn/0.9.0" }]);
	const p = new Updater({ repo, asset: "metalearn", product: "MetaLearn", mode: "binary", current: "0.9.0", restart: async () => {}, fetch: fetchFn });
	await p.check();
	expect(seen[1]!.ua).toBe("MetaLearn/0.9.0");

	// The default source hint names the asset.
	const src = new Updater({ repo, asset: "metalearn", mode: "source", current: "0.9.0", restart: async () => {}, root: "/r", git: async (a) => (a[0] === "rev-parse" ? { code: 0, out: "origin/main", err: "" } : a[0] === "ls-remote" ? { code: 0, out: `${"c".repeat(40)}\tx`, err: "" } : { code: 1, out: "", err: "" }) });
	await src.check();
	expect(src.get().available?.hint).toContain("restart metalearn");

	expect(noUpdateCheckVar("ouroboros")).toBe("OUROBOROS_NO_UPDATE_CHECK");
	expect(noUpdateCheckVar("metalearn")).toBe("METALEARN_NO_UPDATE_CHECK");
	expect(autoCheckEnabled("metalearn", { METALEARN_NO_UPDATE_CHECK: "1" })).toBe(false);
	expect(autoCheckEnabled("metalearn", { OUROBOROS_NO_UPDATE_CHECK: "1" })).toBe(true);
});

test("downloadAndReplace unpacks the asset's executable and names the scratch directory after it", async () => {
	const dir = tmp();
	const src = join(dir, "src");
	mkdirSync(src);
	writeFileSync(join(src, "metalearn"), `#!/bin/sh\necho "metalearn 3.0.0"\n`);
	chmodSync(join(src, "metalearn"), 0o755);
	await Bun.spawn(["tar", "-czf", join(dir, "m.tgz"), "-C", src, "metalearn"]).exited;
	const bytes = new Uint8Array(await Bun.file(join(dir, "m.tgz")).arrayBuffer());
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const target = join(bin, "metalearn");
	writeFileSync(target, "old");
	const asset = { name: "m.tgz", url: "http://x.test/m.tgz", size: bytes.length, sha256: sha(bytes) };
	const uas: string[] = [];
	const fetchFn = (async (_u: string, init: RequestInit) => {
		uas.push((init.headers as Record<string, string>)["User-Agent"]!);
		return new Response(bytes);
	}) as unknown as typeof fetch;
	await downloadAndReplace({ asset, version: "3.0.0", target, executable: "metalearn", fetch: fetchFn });
	expect(readFileSync(target, "utf8")).toContain("metalearn 3.0.0");
	expect(uas).toEqual(["metalearn/3.0.0"]);
	// An archive without the executable of that name fails with its name in the message.
	const other = join(bin, "ouroboros");
	writeFileSync(other, "old");
	await expect(downloadAndReplace({ asset, version: "3.0.0", target: other, executable: "ouroboros", fetch: fetchFn })).rejects.toThrow("no ouroboros executable");
	expect(readdirSync(bin).toSorted()).toEqual(["metalearn", "ouroboros"]);
});

test("dispose: an install waiting on a check in flight fetches nothing, does not restart and rejects", async () => {
	let gate!: () => void;
	const apiHold = new Promise<void>((r) => (gate = r));
	const { u, state } = await autoSetup({ apiHold, autoDownload: false });
	const checking = u.check();
	const installing = u.install();
	const outcome = installing.then(() => undefined, (e: Error) => e);
	u.dispose();
	gate();
	await checking;
	expect((await outcome)?.message).toMatch(/shut down/);
	expect(state.downloads).toBe(0);
	expect(state.restarted).toBe(0);
});

test("dispose: an automatic download in flight is cancelled, leaves the target and no scratch dir, and publishes nothing", async () => {
	let gate!: () => void;
	const hold = new Promise<void>((r) => (gate = r));
	const { u, target, state } = await autoSetup({ hold });
	await u.check();
	expect(state.downloads).toBe(1);
	const seen: unknown[] = [];
	u.subscribe((s) => seen.push(s));
	u.dispose();
	gate();
	await new Promise((r) => setTimeout(r, 200));
	expect(readFileSync(target, "utf8")).toBe("old");
	expect(readdirSync(dirname(target)).filter((n) => n.startsWith(".ouroboros-update-"))).toEqual([]);
	expect(seen).toEqual([]);
	expect(state.restarted).toBe(0);
});

test("downloadAndReplace with an aborted signal rejects as cancelled and leaves the target alone", async () => {
	const { bin, target, asset } = await setup();
	const ctl = new AbortController();
	ctl.abort();
	await expect(downloadAndReplace({ executable: "ouroboros", asset, version: "9.9.9", target, signal: ctl.signal })).rejects.toThrow(/cancelled/);
	expect(readFileSync(target, "utf8")).toBe("old");
	expect(readdirSync(bin)).toEqual(["ouroboros"]);
});
