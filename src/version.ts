// The app version: package version plus the git commit it was built from, marked "(dev)" with uncommitted changes.

import pkg from "../package.json" with { type: "json" };

/** Set by `bun build --define` when compiling the executable (see scripts/commit.ts). */
declare const OUROBOROS_COMMIT: string | undefined;

/** The trimmed stdout of `git <args>` in the repository root, or undefined when it fails. */
function git(...args: string[]) {
	try {
		const r = Bun.spawnSync(["git", "-C", `${import.meta.dir}/..`, ...args], { stdout: "pipe", stderr: "ignore" });
		return r.exitCode === 0 ? r.stdout.toString().trim() : undefined;
	} catch {
		return undefined;
	}
}

/** "<short hash>", "<short hash> (dev)" when the work tree has uncommitted changes, or undefined outside a git checkout. */
export function gitCommit(): string | undefined {
	const hash = git("rev-parse", "--short", "HEAD");
	if (!hash) return undefined;
	return git("status", "--porcelain") ? `${hash} (dev)` : hash;
}

/** Running the compiled release executable (`bun run compile`), as opposed to `bun src/index.ts` in a checkout. */
export const isCompiled = typeof OUROBOROS_COMMIT === "string";

/** The bare package version, e.g. "0.1.1". */
export const PACKAGE_VERSION: string = pkg.version;

/** "get-ouroboros/ouroboros", from package.json's `repository` ("github:get-ouroboros/ouroboros"). */
export const REPO: string = String(pkg.repository).replace(/^github:/, "");

const commit = typeof OUROBOROS_COMMIT === "string" ? OUROBOROS_COMMIT : gitCommit();

/** e.g. "0.1.1 37e8d64 (dev)", or just "0.1.1" when the commit is unknown. */
export const VERSION = commit ? `${pkg.version} ${commit}` : pkg.version;
