// The composer's /open: folders typed relative to the session's folder, kept inside the workspace root.

import { listDirs, relativeTo } from "./workspaces.ts";

/** Joins `typed` onto root-relative `base` (a leading "/" starts from the root), resolving "." and "..".
 *  Undefined when ".." would leave the root. */
function resolveRelative(base: string, typed: string): string | undefined {
	const out = typed.startsWith("/") ? [] : base.split("/").filter(Boolean);
	for (const part of typed.split("/")) {
		if (!part || part === ".") continue;
		if (part !== "..") out.push(part);
		else if (!out.pop()) return undefined;
	}
	return out.join("/");
}

const absolute = (root: string, rel: string) => (rel ? `${root.replace(/\/+$/, "")}/${rel}` : root);

/** The folder `typed` names relative to `cwd` (to the root when `cwd` is outside it), or undefined when it leaves the root. */
export function openTarget(root: string, cwd: string | undefined, typed: string): string | undefined {
	const rel = resolveRelative((cwd !== undefined && relativeTo(root, cwd)) || "", typed);
	return rel === undefined ? undefined : absolute(root, rel);
}

/** Subfolder listings by absolute folder; undefined while loading (a failed load lists none). */
const dirs = new Map<string, string[] | undefined>();

/** "/open" completions: the subfolders of the typed parent folder whose names start with the last typed segment.
 *  Returns none until the listing arrives, then calls `refresh`. */
export function dirChoices(root: string, cwd: string | undefined, raw: string, refresh: () => void): { name: string; hint: string }[] {
	const i = raw.lastIndexOf("/");
	const parent = raw.slice(0, i + 1);
	const want = raw.slice(i + 1).toLowerCase();
	const dir = openTarget(root, cwd, parent);
	if (dir === undefined) return [];
	if (!dirs.has(dir)) {
		dirs.set(dir, undefined);
		listDirs(relativeTo(root, dir) ?? "").then(
			(r) => dirs.set(dir, r.dirs),
			() => dirs.set(dir, []),
		).then(refresh);
	}
	return (dirs.get(dir) ?? []).filter((d) => d.toLowerCase().startsWith(want)).map((d) => ({ name: `${parent}${d}/`, hint: absolute(dir, d) }));
}
