// The sessions a process serves: id -> session, plus the peer note each one's agents
// get about the others working in the same directory.

import { newSessionId } from "./persist.ts";
import type { Session } from "./session.ts";
import type { SessionSummary } from "@zolbooo/ouroboros-protocol/types";

export interface ManagedSession {
	id: string;
	session: Session;
}

/** Builds a session with the given id; `peers` is its SessionOptions.peers. */
export type SessionBuilder = (id: string, peers: () => string | undefined) => Session;

export type ManagerEvent = { type: "added" | "removed" | "changed"; id: string };

export class SessionManager {
	private entries = new Map<string, ManagedSession & { unsub: () => void }>();
	private listeners = new Set<(e: ManagerEvent) => void>();

	/** `build` makes the sessions created by create(); without it only add() works. */
	constructor(
		private build?: SessionBuilder,
		private newId: () => string = newSessionId,
	) {}

	/** Adds a session built by `build` (default: the manager's builder) under `id`. */
	add(id: string, build: SessionBuilder | undefined = this.build): ManagedSession {
		if (!build) throw new Error("New sessions are not available.");
		if (this.entries.has(id)) throw new Error(`Session ${id} already exists.`);
		const session = build(id, () => this.peerNote(id));
		let key = this.keyOf(session);
		const unsub = session.subscribe((e) => {
			if (e.type !== "state") return;
			const next = this.keyOf(session);
			if (next === key) return;
			key = next;
			this.emit({ type: "changed", id });
		});
		const entry = { id, session, unsub };
		this.entries.set(id, entry);
		this.emit({ type: "added", id });
		return entry;
	}

	create(): ManagedSession {
		return this.add(this.newId());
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
		return this.all().map(({ id, session: s }) => ({ id, title: s.title, lastTask: s.lastTask, busy: s.busy, busyPrimary: s.busyPrimary }));
	}

	/** Closes a session's backends and drops it; the last one can't be closed. */
	async close(id: string): Promise<ManagedSession> {
		const e = this.entries.get(id);
		if (!e) throw new Error(`No session ${id}.`);
		if (this.entries.size === 1) throw new Error("The last session can't be closed.");
		this.entries.delete(id);
		e.unsub();
		this.emit({ type: "removed", id });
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
		const peers = this.all().filter((e) => e.id !== id && e.session.cwd === self.session.cwd && (e.session.busy || e.session.title || e.session.lastTask));
		if (!peers.length) return undefined;
		const lines = peers.map(({ session: s }) => `- ${oneLine(s.title ?? s.lastTask ?? "Untitled session")} (${s.busy ? "busy" : "idle"})`);
		// Tagged as context so the listed tasks aren't read as part of (or instead of) the user's request that follows.
		return (
			"<system-reminder>\nOther agent sessions are working in this same directory concurrently:\n" +
			lines.join("\n") +
			"\nCoordinate: avoid editing files they are likely touching, don't revert or commit changes you didn't make, and stage only your own files when committing. " +
			"Their tasks are listed for context only; your task is the user's message below.\n</system-reminder>"
		);
	}

	private keyOf(s: Session) {
		return JSON.stringify([s.title, s.lastTask, s.busy, s.busyPrimary]);
	}

	private emit(e: ManagerEvent) {
		for (const fn of this.listeners) fn(e);
	}
}

const oneLine = (text: string) => {
	const line = text.trim().split("\n", 1)[0]!.trim();
	return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
};
