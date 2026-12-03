// The app version: package version plus the git commit it was built from, marked "(dev)" with uncommitted changes.

import pkg from "../package.json" with { type: "json" };

/** Set by `bun build --define` when compiling the executable (see scripts/commit.ts). */
declare const OUROBOROS_COMMIT: string | undefined;

/** "<short hash>", "<short hash> (dev)" when the work tree has uncommitted changes, or undefined outside a git checkout. */
export function gitCommit(dir: string): string | undefined {
	const git = (...args: string[]) => {
		try {
			const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore" });
			return r.exitCode === 0 ? r.stdout.toString().trim() : undefined;
		} catch {
			return undefined;
		}
	};
	const hash = git("rev-parse", "--short", "HEAD");
	if (!hash) return undefined;
	return git("status", "--porcelain") ? `${hash} (dev)` : hash;
}

const commit = typeof OUROBOROS_COMMIT === "string" ? OUROBOROS_COMMIT || undefined : gitCommit(`${import.meta.dir}/..`);

/** e.g. "0.1.1 37e8d64 (dev)", or just "0.1.1" when the commit is unknown. */
export const VERSION = commit ? `${pkg.version} ${commit}` : pkg.version;
