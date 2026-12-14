// Workspaces: sessions can run in folders inside the directory the server was launched in (the root).
// Pure helpers label and group sessions by folder for the sidebar, and list the folders a session may start in.

import type { ClientMessage, DirListing, SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { request } from "./bus.ts";

const trimEnd = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** `dir` relative to `root` ("" for the root itself), or undefined when it is outside it. */
export function relativeTo(root: string, dir: string): string | undefined {
	const r = trimEnd(root);
	const d = trimEnd(dir);
	if (d === r) return "";
	const prefix = r.endsWith("/") ? r : `${r}/`;
	return d.startsWith(prefix) ? d.slice(prefix.length) : undefined;
}

/** The root's last path segment (or the root itself); a folder inside it relative to it; anything else as is. */
export function workspaceLabel(root: string, cwd: string): string {
	const rel = relativeTo(root, cwd);
	return rel === undefined ? cwd : rel || (trimEnd(root).split("/").filter(Boolean).pop() ?? root);
}

export interface SessionGroup {
	cwd: string;
	label: string;
	sessions: SessionSummary[];
}

/**
 * Sessions grouped by folder. With a root: one group per `known` folder (seen earlier, in the user's order) first, then
 * per session folder by first appearance. The root has a group only when `known` lists it or a session runs there; it
 * is then labelled by its name and placed like any other. `known` folders keep their group even once their last
 * session is closed. Without a root: a single group with every session.
 */
export function groupSessions(sessions: SessionSummary[], root?: string, known: Iterable<string> = []): SessionGroup[] {
	if (root === undefined) return [{ cwd: "", label: "", sessions: [...sessions] }];
	const groups = new Map<string, SessionGroup>();
	const order = [...known];
	for (const cwd of [...order, ...sessions.map((x) => x.cwd)]) {
		const key = trimEnd(cwd);
		if (!groups.has(key)) groups.set(key, { cwd, label: workspaceLabel(root, cwd), sessions: [] });
	}
	for (const x of sessions) groups.get(trimEnd(x.cwd))!.sessions.push(x);
	return [...groups.values()];
}

type DirsReply = { type: "dirs" } & DirListing;

/** The subfolders of `path` (relative to the root, "" for the root). */
export const listDirs = (path: string) => request<DirsReply>({ type: "listDirs", path } satisfies ClientMessage as { type: string });
