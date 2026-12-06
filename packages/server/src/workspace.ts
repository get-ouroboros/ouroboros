// Workspaces: directories inside the launch directory (the root) that sessions can run in.

import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DirListing } from "@get-ouroboros/ouroboros-protocol/types";

/** The most subdirectories listDirs returns. */
const MAX_DIRS = 500;

/**
 * Resolves `path` (relative to `root`, or absolute) to a directory inside `root`, following symlinks. Returns its cwd
 * under `root` as given (not realpath'd) and its canonical "/"-separated path relative to it. Throws when missing,
 * outside root or not a directory.
 */
export function resolveWorkspace(root: string, path = ""): { cwd: string; path: string } {
	let realRoot: string;
	let real: string;
	try {
		realRoot = realpathSync(root);
		real = realpathSync(resolve(realRoot, path));
	} catch {
		throw new Error(`No such directory: ${path}`);
	}
	const rel = relative(realRoot, real);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} is outside ${root}.`);
	if (!statSync(real).isDirectory()) throw new Error(`${path} is not a directory.`);
	return { cwd: rel ? join(root, rel) : root, path: rel.split(sep).join("/") };
}

/** The subdirectories of `path` inside `root`, without hidden ones and node_modules. */
export function listDirs(root: string, path = ""): DirListing {
	const ws = resolveWorkspace(root, path);
	const dirs: string[] = [];
	for (const e of readdirSync(ws.cwd, { withFileTypes: true })) {
		if (e.name.startsWith(".") || e.name === "node_modules") continue;
		if (e.isDirectory()) dirs.push(e.name);
		else if (e.isSymbolicLink()) {
			try {
				resolveWorkspace(root, join(ws.cwd, e.name));
				dirs.push(e.name);
			} catch {}
		}
	}
	dirs.sort((a, b) => a.localeCompare(b));
	const truncated = dirs.length > MAX_DIRS;
	return { root, path: ws.path, dirs: dirs.slice(0, MAX_DIRS), ...(truncated && { truncated: true }) };
}
