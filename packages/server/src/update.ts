// Self-update for apps built on this package: finds a newer release on GitHub (or, in a source checkout, new upstream
// commits) and, for the compiled executable, downloads, verifies and swaps itself in. The app's `restart` callback
// relaunches it afterwards. Expects the release layout `<asset>-<tag>-<platform>-<arch>.tar.gz` (see UpdaterOptions).

import { accessSync, chmodSync, constants, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UpdateStatus } from "@get-ouroboros/ouroboros-protocol/types";
import { envPrefix } from "@get-ouroboros/ouroboros-core";

const STALL_TIMEOUT_MS = 60_000;
const CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 250;
const VERSION_TIMEOUT_MS = 15_000;

const parseVersion = (v: string) => {
	const [core = "", pre] = v.trim().replace(/^v/, "").split(/-(.*)/s);
	return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
};

/** Compares "x.y.z" versions (an optional leading "v"; a "-prerelease" suffix sorts below the release). Negative
 *  when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
	const x = parseVersion(a);
	const y = parseVersion(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length, 3); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d) return d;
	}
	if (x.pre === undefined || y.pre === undefined) return x.pre === y.pre ? 0 : x.pre === undefined ? 1 : -1;
	// Dot-separated identifiers: numbers compare as numbers and sort below words.
	const xs = x.pre.split(".");
	const ys = y.pre.split(".");
	for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
		const p = xs[i];
		const q = ys[i];
		if (p === undefined) return -1;
		if (q === undefined) return 1;
		const pn = /^\d+$/.test(p);
		const qn = /^\d+$/.test(q);
		if (pn && qn) {
			if (Number(p) !== Number(q)) return Number(p) - Number(q);
		} else if (pn !== qn) return pn ? -1 : 1;
		else if (p !== q) return p < q ? -1 : 1;
	}
	return 0;
}

/** The release build of the latest GitHub release for this platform. */
export interface ReleaseAsset {
	name: string;
	url: string;
	size?: number;
	/** Lowercase hex SHA-256 from the API's "sha256:<hex>" digest. */
	sha256?: string;
}

export interface Release {
	/** "0.21.0" */
	version: string;
	url?: string;
	/** Undefined when the release has no build for this platform. */
	asset?: ReleaseAsset;
}

/** The fields of GitHub's "latest release" response used here. */
interface ReleaseJson {
	tag_name?: unknown;
	html_url?: unknown;
	assets?: { name?: unknown; browser_download_url?: unknown; size?: unknown; digest?: unknown }[];
}

const str = (x: unknown) => (typeof x === "string" && x ? x : undefined);

/** Reads a "latest release" API response; undefined when it has no usable tag. The asset is the one named
 *  `<asset>-<tag>-<platform>-<arch>.tar.gz`. */
export function parseRelease(json: unknown, asset: string, platform = process.platform, arch = process.arch): Release | undefined {
	const r = json as ReleaseJson | null;
	const tag = str(r?.tag_name);
	if (!tag) return undefined;
	const name = `${asset}-${tag}-${platform}-${arch}.tar.gz`;
	const a = Array.isArray(r?.assets) ? r.assets.find((x) => x?.name === name) : undefined;
	const url = str(a?.browser_download_url);
	const digest = str(a?.digest)?.match(/^sha256:([0-9a-f]{64})$/i);
	return {
		version: tag.replace(/^v/, ""),
		url: str(r?.html_url),
		asset: a && url ? { name, url, size: typeof a.size === "number" ? a.size : undefined, sha256: digest?.[1]?.toLowerCase() } : undefined,
	};
}

/** The latest release of `repo` ("owner/name"); `asset` is the release asset prefix, `product` the User-Agent name. */
export async function fetchLatestRelease(repo: string, asset: string, current: string, fetchFn: typeof fetch = fetch, product = asset): Promise<Release | undefined> {
	const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
		headers: { Accept: "application/vnd.github+json", "User-Agent": `${product}/${current}` },
		signal: AbortSignal.timeout(20_000),
	});
	if (!res.ok) throw new Error(`GitHub answered ${res.status} ${res.statusText}`.trim());
	return parseRelease(await res.json(), asset);
}

/** Whether `dir` can be written to (so the executable in it can be replaced). */
export const isWritable = (dir: string) => {
	try {
		accessSync(dir, constants.W_OK);
		return true;
	} catch {
		return false;
	}
};

/** The status's `available` for a release newer than `current` (undefined when there is none). For the binary: it
 *  can be installed only with a build for this platform that has a digest, into a writable directory. */
export function availableFrom(release: Release | undefined, current: string, execDir: string, repo: string, writable = isWritable, platform = process.platform, arch = process.arch): UpdateStatus["available"] {
	if (!release || compareVersions(release.version, current) <= 0) return undefined;
	const { version, url, asset } = release;
	const base = { version, url };
	const download = url ?? `https://github.com/${repo}/releases`;
	if (!asset) return { ...base, installable: false, hint: `No release build for ${platform}-${arch}; see ${download}` };
	if (!asset.sha256) return { ...base, installable: false, hint: `The release build has no SHA-256 digest to verify; download it from ${download}` };
	if (!writable(execDir)) return { ...base, installable: false, hint: `Can't write to ${execDir}; download the new version from ${download}` };
	return { ...base, installable: true };
}

/** Runs git with `args` in `cwd`: exit code, trimmed stdout and trimmed stderr. */
export type GitRunner = (args: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

export const runGit: GitRunner = async (args, cwd) => {
	const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { code, out: out.trim(), err: err.trim() };
};

/** For a source checkout: whether its upstream branch has commits it lacks. Read-only (git ls-remote, no fetch).
 *  Undefined when it is up to date, has no upstream or its branch is gone from the remote. Throws when the remote
 *  can't be reached or git can't run. */
export async function sourceUpdate(root: string, repo: string, hint: string, git: GitRunner = runGit): Promise<UpdateStatus["available"]> {
	const up = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], root);
	const slash = up.out.indexOf("/");
	if (up.code !== 0 || slash < 1) return undefined;
	const remote = up.out.slice(0, slash);
	const branch = up.out.slice(slash + 1);
	const ls = await git(["ls-remote", remote, `refs/heads/${branch}`], root);
	if (ls.code !== 0) throw new Error(ls.err || `git ls-remote exited ${ls.code}`);
	const sha = ls.out.split(/\s/)[0];
	if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) return undefined;
	// A commit this checkout has never fetched is new by definition; one it has is new unless HEAD contains it.
	const known = await git(["cat-file", "-e", `${sha}^{commit}`], root);
	if (known.code === 0) {
		const anc = await git(["merge-base", "--is-ancestor", sha, "HEAD"], root);
		if (anc.code !== 1) return undefined;
	}
	return { version: up.out, url: `https://github.com/${repo}`, installable: false, hint };
}

export interface InstallOptions {
	asset: ReleaseAsset;
	/** The new version, which the downloaded executable must report from --version. */
	version: string;
	/** The executable to replace. */
	target: string;
	/** The executable's name inside the archive (the release asset prefix). */
	executable: string;
	/** The User-Agent product name (default: `executable`). */
	product?: string;
	fetch?: typeof fetch;
	onProgress?: (received: number, total: number | undefined) => void;
	onVerifying?: () => void;
	/** How long the download may go without receiving data before it fails (default 60 s). */
	stallTimeoutMs?: number;
	/** Aborting cancels the download; the target is then left untouched and the call rejects. */
	signal?: AbortSignal;
}

const CANCELLED = "the update was cancelled";

const runVersion = async (exe: string) => {
	const p = Bun.spawn([exe, "--version"], { stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: VERSION_TIMEOUT_MS });
	const [out, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { out, code };
};

/** Downloads `asset`, checks its size and SHA-256, unpacks it, runs it with --version and renames it over
 *  `target`. The scratch directory sits next to `target` (the rename stays on one filesystem, so it is atomic) and is
 *  always removed; on any failure `target` is untouched. */
export async function downloadAndReplace({ asset, version, target, executable, product = executable, fetch: fetchFn = fetch, onProgress, onVerifying, stallTimeoutMs = STALL_TIMEOUT_MS, signal }: InstallOptions): Promise<void> {
	if (!asset.sha256) throw new Error("the release build has no SHA-256 digest");
	if (signal?.aborted) throw new Error(CANCELLED);
	const tmp = mkdtempSync(join(dirname(target), `.${executable}-update-`));
	const ctl = new AbortController();
	const cancel = () => ctl.abort();
	signal?.addEventListener("abort", cancel, { once: true });
	let timer: Timer | undefined;
	const arm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => ctl.abort(), stallTimeoutMs);
	};
	try {
		arm();
		const res = await fetchFn(asset.url, { headers: { "User-Agent": `${product}/${version}` }, signal: ctl.signal });
		if (!res.ok || !res.body) throw new Error(`download failed: ${res.status} ${res.statusText}`.trim());
		const total = Number(res.headers.get("content-length")) || asset.size;
		const file = join(tmp, "download.tar.gz");
		const sink = Bun.file(file).writer();
		const hasher = new Bun.CryptoHasher("sha256");
		let received = 0;
		let reported = 0;
		try {
			for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
				arm();
				hasher.update(chunk);
				sink.write(chunk);
				received += chunk.byteLength;
				const now = Date.now();
				if (now - reported >= PROGRESS_INTERVAL_MS) {
					reported = now;
					onProgress?.(received, total);
				}
			}
		} finally {
			await sink.end();
		}
		clearTimeout(timer);
		onProgress?.(received, total);
		if (asset.size !== undefined && received !== asset.size) throw new Error(`downloaded ${received} bytes, expected ${asset.size}`);
		if (hasher.digest("hex") !== asset.sha256) throw new Error("the download's SHA-256 does not match the release's digest");

		onVerifying?.();
		const tar = Bun.spawn(["tar", "-xzf", file, "-C", tmp], { stdout: "ignore", stderr: "pipe", stdin: "ignore" });
		const [err, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
		if (code !== 0) throw new Error(`could not unpack the download: ${err.trim() || `tar exited ${code}`}`);
		const exe = join(tmp, executable);
		if (!lstatSync(exe, { throwIfNoEntry: false })?.isFile()) throw new Error(`the download has no ${executable} executable`);
		chmodSync(exe, 0o755);
		const ran = await runVersion(exe).catch((e: Error) => ({ out: "", code: -1, error: e.message }));
		if (ran.code !== 0 || !ran.out.includes(version)) throw new Error(`the downloaded executable did not report version ${version}`);
		// Unpacking and --version run outside the fetch, so a cancel can arrive after the download.
		if (signal?.aborted) throw new Error(CANCELLED);
		renameSync(exe, target);
	} catch (e) {
		if (signal?.aborted) throw new Error(CANCELLED, { cause: e });
		if (ctl.signal.aborted) throw new Error("the download stalled", { cause: e });
		throw e;
	} finally {
		signal?.removeEventListener("abort", cancel);
		clearTimeout(timer);
		rmSync(tmp, { recursive: true, force: true });
	}
}

/** The environment variable that disables automatic checks for an app: `<ASSET>_NO_UPDATE_CHECK`
 *  (OUROBOROS_NO_UPDATE_CHECK for "ouroboros"; see envPrefix). */
export const noUpdateCheckVar = (asset: string) => `${envPrefix(asset)}_NO_UPDATE_CHECK`;

/** Whether automatic checks run for `asset`'s app: not when $<ASSET>_NO_UPDATE_CHECK is set to anything but "" or "0". */
export const autoCheckEnabled = (asset: string, env: Record<string, string | undefined> = process.env) => {
	const v = env[noUpdateCheckVar(asset)];
	return !v || v === "0";
};

export interface UpdaterOptions {
	/** The GitHub repository releases are published to, "owner/name". */
	repo: string;
	/** The release asset prefix and the executable's name inside the archive: releases carry
	 *  `<asset>-<tag>-<platform>-<arch>.tar.gz` (with a SHA-256 digest) containing an `<asset>` executable that
	 *  prints its version for `--version`. Also names the scratch directory `.<asset>-update-*` and, via envPrefix,
	 *  the variable `<ASSET>_NO_UPDATE_CHECK` that disables automatic checks. */
	asset: string;
	/** The User-Agent product name (default: `asset`). */
	product?: string;
	/** The hint shown for a source checkout with new commits (default: pull, reinstall, rebuild and restart `asset`). */
	sourceHint?: string;
	mode: UpdateStatus["mode"];
	/** The bare running version, e.g. "0.20.0". */
	current: string;
	/** Relaunches into the installed executable; resolves once that has started. */
	restart: (version: string) => Promise<void>;
	/** How long the "restarting" status gets to reach pages before `restart` is called, in ms (default 100, like the
	 *  delay startServer uses after `{ type: "restarted" }`). */
	restartDelayMs?: number;
	fetch?: typeof fetch;
	git?: GitRunner;
	/** The executable to replace (default: this process's). */
	target?: string;
	/** A source checkout's root: any directory inside it (default: the directory of the running script). */
	root?: string;
	env?: Record<string, string | undefined>;
	/** Binary mode only: download an installable update as soon as a check finds it, in the background and without
	 *  restarting (default false). The status's `downloaded` then names the version that runs from the next restart,
	 *  and later checks compare releases against it rather than `current`. */
	autoDownload?: boolean;
}

/** Holds the update status, checks for updates and installs them; subscribers see every status change. */
export class Updater {
	private status: UpdateStatus;
	private listeners = new Set<(s: UpdateStatus) => void>();
	private checking?: Promise<void>;
	private busy = false;
	private asset?: ReleaseAsset;
	private timers: Timer[] = [];
	private disposed = false;
	private lifetime = new AbortController();

	constructor(private opts: UpdaterOptions) {
		this.status = { current: opts.current, mode: opts.mode };
	}

	get(): UpdateStatus {
		return this.status;
	}

	subscribe(fn: (s: UpdateStatus) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private set(patch: Partial<UpdateStatus>) {
		if (this.disposed) return;
		this.status = { ...this.status, ...patch };
		for (const key of Object.keys(patch) as (keyof UpdateStatus)[]) if (patch[key] === undefined) delete this.status[key];
		for (const fn of this.listeners) fn(this.status);
	}

	/** First check shortly after now, then every 6 hours (unless disabled by the environment). Does nothing while
	 *  the automatic checks already run, so the Settings toggle can call it on every change. */
	start() {
		if (this.disposed || this.timers.length || !autoCheckEnabled(this.opts.asset, this.opts.env)) return;
		const run = () => void this.check();
		this.timers = [setTimeout(run, CHECK_DELAY_MS), setInterval(run, CHECK_INTERVAL_MS)];
		for (const t of this.timers) t.unref();
	}

	stop() {
		for (const t of this.timers) clearTimeout(t);
		this.timers = [];
	}

	/** Permanent teardown for an app that is restarting or quitting (unlike stop(), start() can't undo it): stops the
	 *  timers, cancels a download in flight and makes the updater inert. A check in flight neither publishes its result
	 *  nor starts a download, later check() and start() do nothing and install() rejects. */
	dispose() {
		this.disposed = true;
		this.stop();
		this.lifetime.abort();
	}

	/** Checks now; concurrent calls share one check. Never rejects: a failure is the status's `error`. With
	 *  `autoDownload`, it resolves once the check is done: a download it starts continues in the background (see the
	 *  status's `installing`, and `downloaded` when it is done). */
	check(): Promise<void> {
		// A check mid-install (or while restarting into it) would overwrite the asset being installed.
		if (this.disposed || this.installing) return Promise.resolve();
		this.checking ??= this.run().finally(() => {
			this.checking = undefined;
		});
		return this.checking;
	}

	private async run() {
		this.set({ checking: true, error: undefined });
		try {
			let available: UpdateStatus["available"];
			let download: { available: NonNullable<UpdateStatus["available"]>; asset: ReleaseAsset } | undefined;
			if (this.opts.mode === "source") {
				available = await sourceUpdate(this.opts.root ?? dirname(Bun.main), this.opts.repo, this.opts.sourceHint ?? `git pull, reinstall and rebuild, then restart ${this.opts.asset}`, this.opts.git);
			} else {
				const target = this.opts.target ?? process.execPath;
				const release = await fetchLatestRelease(this.opts.repo, this.opts.asset, this.opts.current, this.opts.fetch, this.opts.product);
				// What is already downloaded is the baseline: the same release isn't found (and fetched) again.
				available = availableFrom(release, this.status.downloaded ?? this.opts.current, dirname(target), this.opts.repo);
				this.asset = available ? release?.asset : undefined;
				if (this.opts.autoDownload && available?.installable && this.asset) download = { available, asset: this.asset };
			}
			// `installing` is set in the same update as the result, so nothing can interleave before the download starts.
			this.set({ available, checking: undefined, checkedAt: Date.now(), error: undefined, ...(download && !this.busy && { installing: { phase: "downloading", received: 0, total: download.asset.size } }) });
			// A waiting install() takes over the download, and a disposed updater downloads nothing.
			if (download && !this.busy && !this.disposed) void this.autoDownload(download.available, download.asset);
		} catch (e) {
			this.set({ checking: undefined, checkedAt: Date.now(), error: `Couldn't check for updates: ${(e as Error).message}` });
		}
	}

	/** Downloads `asset` over the executable and publishes its progress as `installing`. */
	private fetchAndReplace(available: NonNullable<UpdateStatus["available"]>, asset: ReleaseAsset) {
		return downloadAndReplace({
			asset,
			version: available.version,
			target: this.opts.target ?? process.execPath,
			executable: this.opts.asset,
			product: this.opts.product,
			fetch: this.opts.fetch,
			onProgress: (received, total) => this.set({ installing: { phase: "downloading", received, total } }),
			onVerifying: () => this.set({ installing: { phase: "verifying" } }),
			signal: this.lifetime.signal,
		});
	}

	/** The background download after a check (`installing` is already set); never rejects. */
	private async autoDownload(available: NonNullable<UpdateStatus["available"]>, asset: ReleaseAsset) {
		try {
			await this.fetchAndReplace(available, asset);
			this.set({ installing: undefined, available: undefined, downloaded: available.version, error: undefined });
		} catch (e) {
			this.set({ installing: undefined, error: `Update failed: ${(e as Error).message}` });
		}
	}

	/** Whether an install has begun: from when `install()` passes its guards (even while it waits for a check in
	 *  flight) until it fails; after a successful install it stays true, as the status stays at "restarting". */
	get installing(): boolean {
		return this.busy || !!this.status.installing;
	}

	/** Downloads and installs the available update, then restarts. Rejects when it can't start; a failure while
	 *  installing is the status's `error` instead. */
	async install(): Promise<void> {
		if (this.disposed) throw new Error("The updater has been shut down.");
		if (this.opts.mode !== "binary") throw new Error("This is a source checkout; update it with git.");
		if (this.installing) throw new Error("An update is already being installed.");
		// `busy` covers only the wait for a check in flight; from "downloading" on, `status.installing` does, so it is
		// already clear when a failure is published.
		this.busy = true;
		let available: NonNullable<UpdateStatus["available"]>, asset: ReleaseAsset;
		try {
			// A check already in flight would replace the asset mid-download: let it finish, then install what it found.
			await this.checking;
			if (this.disposed) throw new Error("The updater has been shut down.");
			const found = this.status.available;
			if (!found?.installable || !this.asset) throw new Error(found?.hint ?? "There is no update to install.");
			available = found;
			asset = this.asset;
			this.set({ error: undefined, installing: { phase: "downloading", received: 0, total: asset.size } });
		} finally {
			this.busy = false;
		}
		try {
			await this.fetchAndReplace(available, asset);
			this.set({ installing: { phase: "restarting" } });
			await new Promise((r) => setTimeout(r, this.opts.restartDelayMs ?? 100));
			if (this.disposed) return;
			await this.opts.restart(available.version);
		} catch (e) {
			this.set({ installing: undefined, error: `Update failed: ${(e as Error).message}` });
		}
	}
}
