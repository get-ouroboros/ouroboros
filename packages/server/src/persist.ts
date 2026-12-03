// Saved sessions for --resume: each role's model, effort and backend session id, and the launch's Loop on/off, in ~/.ouroboros/sessions/<id>.json,
// and the transcript (event log, title, last task) the web UI replays, in <id>.history.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "./session.ts";
import { type AgentRole, type Effort, type Finish } from "@zolbooo/ouroboros-protocol/types";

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
	/** The launch directory (workspace root) the session's cwd was opened in; absent when saved before workspaces. */
	root?: string;
	/** Loop settings; absent when the session has no loop. */
	rounds?: number;
	finish?: Finish;
	/** Loop on/off of the launch the session last ran in; absent when saved before it was stored. */
	loopEnabled?: boolean;
	yolo?: boolean;
	updatedAt: string;
	/** The session's agents by role id. The default app saves builder, simplifier and planner (absent in sessions
	 *  saved before plan mode existed); other apps save whichever roles they configure. */
	roles: SavedRoles;
	/** Opaque data of the embedding app, saved and loaded untouched (see SessionStore.setExtra). */
	extra?: Record<string, unknown>;
}

export type SavedRoles = Partial<Record<AgentRole, SavedRole>>;

/** What the web UI shows of a session: replayed to clients on connect after a resume. */
export interface SavedHistory {
	title?: string;
	lastTask?: string;
	events: SessionEvent[];
}

/** The environment variable prefix for an app name: "sec-ouroboros" -> "SEC_OUROBOROS". */
export const envPrefix = (appName: string) => appName.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/** The app's home directory: $<APP>_HOME, else ~/.<appName> (default app: OUROBOROS_HOME, ~/.ouroboros). */
export const appHome = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_HOME`] || join(homedir(), `.${appName}`);

/** Saved sessions' directory: $<APP>_SESSIONS_DIR, else <appHome>/sessions (default app: OUROBOROS_SESSIONS_DIR,
 *  ~/.ouroboros/sessions). */
export const sessionsDir = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_SESSIONS_DIR`] || join(appHome(appName), "sessions");

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const isValidId = (id: string) => ID_RE.test(id);

export const newSessionId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** required: the roles the caller configures, each of which must be saved (default: builder). Any role that is
 *  saved must have a spec. aliases: old role id -> current one, for sessions saved before a role was renamed. */
export function loadSaved(id: string, dir = sessionsDir(), required: readonly AgentRole[] = ["builder"], aliases: Record<string, AgentRole> = {}): SavedSession {
	if (!isValidId(id)) throw new Error(`invalid session id "${id}"`);
	let text: string;
	try {
		text = readFileSync(join(dir, `${id}.json`), "utf8");
	} catch {
		throw new Error(`no saved session "${id}" in ${dir}`);
	}
	const s = JSON.parse(text) as SavedSession;
	// Roles saved under an old id (aliases: old -> new) are renamed, unless the new id is saved too.
	if (s?.roles && typeof s.roles === "object")
		for (const [from, to] of Object.entries(aliases))
			if (s.roles[from] && !s.roles[to]) {
				s.roles[to] = s.roles[from];
				delete s.roles[from];
			}
	const roles = s?.roles && typeof s.roles === "object" ? Object.values(s.roles) : [];
	const ok = !!s?.cwd && roles.length > 0 && roles.every((r) => typeof r?.spec === "string" && !!r.spec) && required.every((r) => !!s.roles[r]?.spec);
	if (!ok || (s.extra !== undefined && (typeof s.extra !== "object" || s.extra === null || Array.isArray(s.extra)))) throw new Error(`saved session "${id}" is malformed`);
	return s;
}

/** The saved transcript of a session; undefined when there is none or it can't be read. */
export function loadHistory(id: string, dir = sessionsDir()): SavedHistory | undefined {
	if (!isValidId(id)) return undefined;
	try {
		const h = JSON.parse(readFileSync(join(dir, `${id}.history.json`), "utf8")) as SavedHistory;
		return Array.isArray(h?.events) ? h : undefined;
	} catch {
		return undefined;
	}
}

const writeAtomic = (file: string, data: unknown, space?: string) => {
	writeFileSync(`${file}.tmp`, JSON.stringify(data, null, space));
	renameSync(`${file}.tmp`, file);
};

/** Writes the saved session on every change, once a backend session has started. */
export class SessionStore {
	private data: SavedSession;
	private historyTimer?: ReturnType<typeof setTimeout>;
	private historySource?: () => SavedHistory;

	constructor(
		init: Omit<SavedSession, "updatedAt">,
		private dir = sessionsDir(),
	) {
		const roles: SavedRoles = {};
		for (const [role, r] of Object.entries(init.roles)) if (r) roles[role] = { ...r };
		this.data = { ...init, updatedAt: new Date().toISOString(), roles };
		if (init.rounds === undefined) delete this.data.rounds;
		if (init.finish === undefined) delete this.data.finish;
	}

	get id(): string {
		return this.data.id;
	}

	/** True once any agent has a backend session, i.e. there is something to resume. */
	get started(): boolean {
		return Object.values(this.data.roles).some((r) => !!r?.sessionId);
	}

	setSessionId(role: AgentRole, sessionId: string | undefined) {
		const cur = this.data.roles[role];
		if (!cur || cur.sessionId === sessionId) return;
		cur.sessionId = sessionId;
		this.save();
	}

	/** Model/effort/rounds/finish changes. A different backend kind drops the role's session id. rounds and finish
	 *  undefined (a session without the loop) leave them out of the saved file. */
	update(roles: Partial<Record<AgentRole, { spec: string; effort?: Effort }>>, rounds?: number, finish?: Finish) {
		let changed = rounds !== this.data.rounds || finish !== this.data.finish;
		if (rounds === undefined) delete this.data.rounds;
		else this.data.rounds = rounds;
		if (finish === undefined) delete this.data.finish;
		else this.data.finish = finish;
		for (const [role, next] of Object.entries(roles)) {
			if (!next) continue;
			const cur = (this.data.roles[role] ??= { spec: next.spec, effort: next.effort });
			if (cur.spec === next.spec && cur.effort === next.effort) continue;
			if (cur.spec.split(":")[0] !== next.spec.split(":")[0]) cur.sessionId = undefined;
			cur.spec = next.spec;
			cur.effort = next.effort;
			changed = true;
		}
		if (changed) this.save();
	}

	/** The launch's Loop on/off, so --resume starts with it. */
	setLoopEnabled(on: boolean) {
		if (this.data.loopEnabled === on) return;
		this.data.loopEnabled = on;
		this.save();
	}

	get extra(): Record<string, unknown> | undefined {
		return this.data.extra;
	}

	/** Replaces the opaque extra data (undefined removes it) and saves. */
	setExtra(extra: Record<string, unknown> | undefined) {
		if (extra === undefined) delete this.data.extra;
		else this.data.extra = extra;
		this.save();
	}

	save() {
		if (!this.started) return;
		this.data.updatedAt = new Date().toISOString();
		mkdirSync(this.dir, { recursive: true });
		const file = join(this.dir, `${this.data.id}.json`);
		writeAtomic(file, this.data, "\t");
	}

	/** Saves the transcript from get() within delayMs, coalescing bursts of events (text deltas). */
	scheduleHistory(get: () => SavedHistory, delayMs = 1000) {
		this.historySource = get;
		if (this.historyTimer) return;
		this.historyTimer = setTimeout(() => this.flushHistory(), delayMs);
		(this.historyTimer as { unref?: () => void }).unref?.();
	}

	/** Writes a pending transcript now (on exit). Nothing is written before a backend session has started. */
	flushHistory() {
		clearTimeout(this.historyTimer);
		this.historyTimer = undefined;
		const get = this.historySource;
		if (!get || !this.started) return;
		this.historySource = undefined;
		mkdirSync(this.dir, { recursive: true });
		writeAtomic(join(this.dir, `${this.data.id}.history.json`), get());
	}
}

/** A launch's saved sessions, resumed together by one id: <sessionsDir>/<id>.workspace.json. */
export interface SavedWorkspace {
	id: string;
	/** Member session ids, the primary (first) session first. */
	sessions: string[];
	updatedAt: string;
}

/** The saved workspace with `id`, or undefined when there is none; throws for an invalid id or a malformed file. */
export function loadWorkspace(id: string, dir = sessionsDir()): SavedWorkspace | undefined {
	if (!isValidId(id)) throw new Error(`invalid workspace id "${id}"`);
	let text: string;
	try {
		text = readFileSync(join(dir, `${id}.workspace.json`), "utf8");
	} catch {
		return undefined;
	}
	const w = JSON.parse(text) as SavedWorkspace;
	if (!w || !Array.isArray(w.sessions) || !w.sessions.length || !w.sessions.every((s) => typeof s === "string" && isValidId(s)))
		throw new Error(`saved workspace "${id}" is malformed`);
	return { ...w, id };
}

/** Writes the launch's workspace file: its open, started sessions' ids, primary first. */
export function saveWorkspace(id: string, sessions: string[], dir = sessionsDir()) {
	mkdirSync(dir, { recursive: true });
	const data: SavedWorkspace = { id, sessions, updatedAt: new Date().toISOString() };
	writeAtomic(join(dir, `${id}.workspace.json`), data, "\t");
}

/** The command that resumes a saved session; `appName` is the executable's name. */
export const resumeHint = (id: string, appName = "ouroboros") => `To resume this session: ${appName} --resume ${id}`;
