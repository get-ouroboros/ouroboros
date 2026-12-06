// The sessions a process serves: id -> session, plus the peer note each one's agents
// get about the others working in the same or overlapping directories.

import { newSessionId } from "./persist.ts";
import type { Session, SessionFork } from "./session.ts";
import { sep } from "node:path";
import type { DirListing, SessionSummary } from "@zolbooo/ouroboros-protocol/types";
import { listDirs, resolveWorkspace } from "./workspace.ts";

export interface ManagedSession {
	id: string;
	session: Session;
}

/** Builds a session with the given id; `peers` is its SessionOptions.peers, `cwd` its directory (default: the builder's),
 *  `fork` what it starts from when it is a fork of another session (see SessionManager.fork). */
export type SessionBuilder = (id: string, peers: () => string | undefined, cwd?: string, fork?: SessionFork) => Session;

/** removed carries the closed session's cwd, since the session is no longer in the manager when it is emitted. */
export type ManagerEvent = { type: "added" | "changed"; id: string } | { type: "removed"; id: string; cwd: string };

export class SessionManager {
	private entries = new Map<string, ManagedSession & { unsub: () => void }>();
	private listeners = new Set<(e: ManagerEvent) => void>();
	private seenFolders = new Set<string>();

	/** `build` makes the sessions created by create(); without it only add() works. `root` is the workspace root:
	 *  with it, create() and dirs() can open directories inside it. `folders` are the folders a resumed workspace
	 *  had sessions in (absolute or relative to the root): they are listed first, in order, and ones that no longer
	 *  resolve inside the root are dropped. Without a root they are ignored. */
	constructor(
		private build?: SessionBuilder,
		private newId: () => string = newSessionId,
		readonly root?: string,
		folders: Iterable<string> = [],
	) {
		if (root === undefined) return;
		for (const d of folders) {
			try {
				this.seenFolders.add(resolveWorkspace(root, d).cwd);
			} catch {}
		}
	}

	/** Adds a session built by `build` (default: the manager's builder) under `id`. */
	add(id: string, build: SessionBuilder | undefined = this.build, cwd?: string, fork?: SessionFork): ManagedSession {
		if (!build) throw new Error("New sessions are not available.");
		if (this.entries.has(id)) throw new Error(`Session ${id} already exists.`);
		const session = build(id, () => this.peerNote(id), cwd, fork);
		let key = this.keyOf(id, session);
		const unsub = session.subscribe((e) => {
			if (e.type !== "state" && e.type !== "permission" && e.type !== "question" && e.type !== "permission-resolved" && e.type !== "question-resolved") return;
			const next = this.keyOf(id, session);
			if (next === key) return;
			key = next;
			this.emit({ type: "changed", id });
		});
		const entry = { id, session, unsub };
		this.entries.set(id, entry);
		this.seenFolders.add(session.cwd);
		this.emit({ type: "added", id });
		return entry;
	}

	/** The folders (absolute paths) that have had a session, oldest first. Closing sessions never removes one. */
	folders(): string[] {
		return [...this.seenFolders];
	}

	/** A new session in `path` (inside the root, absolute or relative to it), or the builder's default directory. */
	create(path?: string): ManagedSession {
		if (path === undefined) return this.add(this.newId());
		return this.add(this.newId(), undefined, resolveWorkspace(this.requireRoot(), path).cwd);
	}

	/** A new session in session `id`'s directory, built from its forkSource(): same models, efforts and loop settings,
	 *  its transcript, and copies of its agents' conversations. The source session is left as it is. */
	async fork(id: string): Promise<ManagedSession & { note?: string }> {
		const src = this.entries.get(id);
		if (!src) throw new Error(`No session ${id}.`);
		const fork = await src.session.forkSource();
		return { ...this.add(this.newId(), undefined, src.session.cwd, fork), ...(fork.note && { note: fork.note }) };
	}

	/** The subdirectories of `path` inside the root. */
	dirs(path?: string): DirListing {
		return listDirs(this.requireRoot(), path);
	}

	private requireRoot(): string {
		if (this.root === undefined) throw new Error("Workspaces are not available.");
		return this.root;
	}

	/** The session with `id`, or the first one when it is missing or unknown. */
	get(id?: string | null): ManagedSession {
		const e = (id && this.entries.get(id)) || this.entries.values().next().value;
		if (!e) throw new Error("No sessions.");
		return e;
	}

	all(): ManagedSession[] {
		return [...this.entries.values()];
	}

	get busy(): boolean {
		return this.all().some((e) => e.session.busy);
	}

	list(): SessionSummary[] {
		return this.all().map(({ id, session }) => ({ id, ...session.summary() }));
	}

	/** Closes a session's backends and drops it. Closing the last one first opens a fresh, empty session in its
	 *  directory, so there is always one to show. */
	async close(id: string): Promise<ManagedSession> {
		const e = this.entries.get(id);
		if (!e) throw new Error(`No session ${id}.`);
		if (this.entries.size === 1) this.add(this.newId(), undefined, e.session.cwd);
		this.entries.delete(id);
		e.unsub();
		this.emit({ type: "removed", id, cwd: e.session.cwd });
		await e.session.close();
		return e;
	}

	async closeAll(): Promise<void> {
		await Promise.all(this.all().map((e) => e.session.close()));
	}

	subscribe(fn: (e: ManagerEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** What session `id`'s agents are told about the other sessions in its directory; undefined when there are none. */
	peerNote(id: string): string | undefined {
		const self = this.entries.get(id);
		if (!self) return undefined;
		const cwd = self.session.cwd;
		const peers = this.all().filter((e) => e.id !== id && overlaps(e.session.cwd, cwd) && (e.session.busy || e.session.title || e.session.lastTask));
		if (!peers.length) return undefined;
		const same = peers.every((e) => e.session.cwd === cwd);
		const lines = peers.map(
			({ session: s }) => `- ${oneLine(s.title ?? s.lastTask ?? "Untitled session")} (${s.busy ? "busy" : "idle"}${s.cwd === cwd ? "" : `, in ${s.cwd}`})`,
		);
		// Tagged as context so the listed tasks aren't read as part of (or instead of) the user's request that follows.
		return (
			"<system-reminder>\n" +
			(same ? "Other agent sessions are working in this same directory concurrently:\n" : "Other agent sessions are working in this directory or ones that overlap it concurrently:\n") +
			lines.join("\n") +
			"\nCoordinate: avoid editing files they are likely touching, don't revert or commit changes you didn't make, and stage only your own files when committing. " +
			"Their tasks are listed for context only; your task is the user's message below.\n</system-reminder>"
		);
	}

	private keyOf(id: string, s: Session) {
		return JSON.stringify({ id, ...s.summary() });
	}

	private emit(e: ManagerEvent) {
		for (const fn of this.listeners) fn(e);
	}
}

/** Whether one directory is, is inside, or contains the other. */
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const inside = (x: string, y: string) => x === y || x.startsWith(y.endsWith(sep) ? y : y + sep);

const oneLine = (text: string) => {
	const line = text.trim().split("\n", 1)[0]!.trim();
	return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
};
