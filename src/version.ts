// The app version: package version plus the git commit it was built from; from source, just the commit marked "(dev)".

import pkg from "../package.json" with { type: "json" };

/** Set by `bun build --define` when compiling the executable (see scripts/commit.ts). */
declare const OUROBOROS_COMMIT: string | undefined;

/** The short hash of the checked-out commit, or undefined outside a git checkout. */
export function gitCommit(): string | undefined {
	try {
		const r = Bun.spawnSync(["git", "-C", `${import.meta.dir}/..`, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "ignore" });
		return (r.exitCode === 0 && r.stdout.toString().trim()) || undefined;
	} catch {
		return undefined;
	}
}

/** Running the compiled release executable (`bun run compile`), as opposed to `bun src/index.ts` in a checkout. */
export const isCompiled = typeof OUROBOROS_COMMIT === "string";

/** The bare package version, e.g. "0.1.1". */
export const PACKAGE_VERSION: string = pkg.version;

/** "get-ouroboros/ouroboros", from package.json's `repository` ("github:get-ouroboros/ouroboros"). */
export const REPO: string = String(pkg.repository).replace(/^github:/, "");

const commit = typeof OUROBOROS_COMMIT === "string" ? OUROBOROS_COMMIT : gitCommit();

/** e.g. "0.1.1 37e8d64" for the compiled executable, "37e8d64 (dev)" when run from source (`bun src/index.ts`,
 *  `bun run start`, the install-dev shim), whether or not the work tree is clean: a checkout's package version is
 *  only the last release's, so it's left out. */
export const VERSION = (isCompiled ? [pkg.version, commit] : [commit, "(dev)"]).filter(Boolean).join(" ");
