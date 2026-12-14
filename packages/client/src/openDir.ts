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

/** "/open" completions: the subfolders of the typed parent folder whose names start with the last typed segment,
 *  without a trailing slash (typing one lists the picked folder's subfolders). Returns none until the listing arrives,
 *  then calls `refresh`. `list` fetches a listing (tests pass their own). */
export function dirChoices(root: string, cwd: string | undefined, raw: string, refresh: () => void, list: (path: string) => Promise<{ dirs: string[] }> = listDirs): { name: string; hint: string }[] {
	const i = raw.lastIndexOf("/");
	const parent = raw.slice(0, i + 1);
	const want = raw.slice(i + 1).toLowerCase();
	const dir = openTarget(root, cwd, parent);
	if (dir === undefined) return [];
	if (!dirs.has(dir)) {
		dirs.set(dir, undefined);
		list(relativeTo(root, dir) ?? "").then(
			(r) => dirs.set(dir, r.dirs),
			() => dirs.set(dir, []),
		).then(refresh);
	}
	return (dirs.get(dir) ?? []).filter((d) => d.toLowerCase().startsWith(want)).map((d) => ({ name: `${parent}${d}`, hint: absolute(dir, d) }));
}

/** Whether typing "/" after `typed` (the composer's text, caret at its end) picks the selected folder: not right
 *  after a space (a bare "/" starts from the root) or after a "." or ".." segment. */
export const slashCompletes = (typed: string) => !/(?:\s|(?:^|[\s/])\.{1,2})$/.test(typed);

/** The open folder (one of `folders`, as listed) that "/close [typed]" names: `cwd`'s own without `typed`, else the one
 *  `typed` names as "/open" takes it. An error to show instead when it names none. */
export function closeTarget(root: string, cwd: string | undefined, typed: string | undefined, folders: Iterable<string>): { folder: string } | { error: string } {
	const dir = typed ? openTarget(root, cwd, typed) : cwd;
	if (dir === undefined) return { error: typed ? "That folder is outside the workspace." : "No chat is open." };
	const folder = [...folders].find((f) => relativeTo(f, dir) === "");
	return folder === undefined ? { error: "That folder isn't open." } : { folder };
}

/** "/close" completions: the open `folders` inside the root other than `cwd`'s whose names start with `raw` (any case),
 *  relative to `cwd` when inside it and to the root ("/…") otherwise. */
export function closeChoices(root: string, cwd: string | undefined, folders: Iterable<string>, raw: string): { name: string; hint: string }[] {
	const want = raw.toLowerCase();
	return [...folders].flatMap((f) => {
		const rel = relativeTo(root, f);
		if (rel === undefined || (cwd !== undefined && relativeTo(f, cwd) === "")) return [];
		const name = (cwd !== undefined && relativeTo(cwd, f)) || `/${rel}`;
		return name.toLowerCase().startsWith(want) ? [{ name, hint: f }] : [];
	});
}
