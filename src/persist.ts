// Saved sessions for --resume: each role's model, effort and backend session id, in ~/.ouroboros/sessions/<id>.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Effort, Finish, Role } from "./types.ts";

export interface SavedRole {
	/** `kind:model`. */
	spec: string;
	effort?: Effort;
	/** Backend session id (Claude SDK session or ACP session). */
	sessionId?: string;
}

export interface SavedSession {
	id: string;
	cwd: string;
	rounds: number;
	finish?: Finish;
	yolo?: boolean;
	updatedAt: string;
	roles: Record<Role, SavedRole>;
}

export const sessionsDir = () => process.env.OUROBOROS_SESSIONS_DIR ?? join(homedir(), ".ouroboros", "sessions");

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const isValidId = (id: string) => ID_RE.test(id);

export const newSessionId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

export function loadSaved(id: string, dir = sessionsDir()): SavedSession {
	if (!isValidId(id)) throw new Error(`invalid session id "${id}"`);
	let text: string;
	try {
		text = readFileSync(join(dir, `${id}.json`), "utf8");
	} catch {
		throw new Error(`no saved session "${id}" in ${dir}`);
	}
	const s = JSON.parse(text) as SavedSession;
	if (!s.roles?.builder?.spec || !s.roles?.simplifier?.spec || !s.cwd) throw new Error(`saved session "${id}" is malformed`);
	return s;
}

/** Writes the saved session on every change, once a backend session has started. */
export class SessionStore {
	private data: SavedSession;

	constructor(
		init: Omit<SavedSession, "updatedAt">,
		private dir = sessionsDir(),
	) {
		this.data = { ...init, updatedAt: new Date().toISOString(), roles: { builder: { ...init.roles.builder }, simplifier: { ...init.roles.simplifier } } };
	}

	get id(): string {
		return this.data.id;
	}

	/** True once either role has a backend session, i.e. there is something to resume. */
	get started(): boolean {
		return !!(this.data.roles.builder.sessionId || this.data.roles.simplifier.sessionId);
	}

	setSessionId(role: Role, sessionId: string | undefined) {
		if (this.data.roles[role].sessionId === sessionId) return;
		this.data.roles[role].sessionId = sessionId;
		this.save();
	}

	/** Model/effort/rounds/finish changes. A different backend kind drops the role's session id. */
	update(roles: Record<Role, { spec: string; effort?: Effort }>, rounds: number, finish?: Finish) {
		let changed = rounds !== this.data.rounds || finish !== this.data.finish;
		this.data.rounds = rounds;
		this.data.finish = finish;
		for (const role of ["builder", "simplifier"] as Role[]) {
			const cur = this.data.roles[role];
			const next = roles[role];
			if (cur.spec === next.spec && cur.effort === next.effort) continue;
			if (cur.spec.split(":")[0] !== next.spec.split(":")[0]) cur.sessionId = undefined;
			cur.spec = next.spec;
			cur.effort = next.effort;
			changed = true;
		}
		if (changed) this.save();
	}

	save() {
		if (!this.started) return;
		this.data.updatedAt = new Date().toISOString();
		mkdirSync(this.dir, { recursive: true });
		const file = join(this.dir, `${this.data.id}.json`);
		writeFileSync(`${file}.tmp`, JSON.stringify(this.data, null, "\t"));
		renameSync(`${file}.tmp`, file);
	}
}

export const resumeHint = (id: string) => `To resume this session: ouroboros --resume ${id}`;
