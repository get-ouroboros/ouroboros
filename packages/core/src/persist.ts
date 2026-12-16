// Saved sessions for --resume: each role's model, effort and backend session id, and the launch's Loop on/off, in ~/.ouroboros/sessions/<id>.json,
// and the transcript (event log, title, last task) the web UI replays, in <id>.history.json,
// and the conversations /clear removed, in <id>.archive.json.

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ImageStore } from "./image-store.ts";
import type { Session, SessionEvent, SessionState } from "./session.ts";
import { parseModelSpec } from "./backends/index.ts";
import { type Effort, EFFORTS, type Finish, FINISHES, type ImplementerSettings, isValidRounds, parseAgyEffort, parseImplementer, type Role, type SessionPullRequest } from "@get-ouroboros/ouroboros-protocol/types";

export interface SavedRole {
	/** `kind:model`. */
	spec: string;
	effort?: Effort;
	/** Backend session id (Claude SDK session or ACP session). */
	sessionId?: string;
	/** The session's cumulative cost in USD as of its last result: the baseline for the first turn after a resume. */
	costUsd?: number;
}

export interface SavedSession {
	id: string;
	cwd: string;
	/** The launch directory (workspace root) the session's cwd was opened in; absent when saved before workspaces. */
	root?: string;
	/** Loop settings; absent when the session has no loop. */
	rounds?: number;
	finish?: Finish;
	implementer?: ImplementerSettings;
	/** Research mode was on (the builder read-only); absent when off. Restored with the session, not a workspace preference. */
	research?: true;
	/** Loop on/off of the launch the session last ran in; absent when saved before it was stored. */
	loopEnabled?: boolean;
	yolo?: boolean;
	updatedAt: string;
	/** The session's agents by role id. The default app saves builder and simplifier (sessions saved before plan
	 *  mode was removed may also hold a "planner", which is ignored); other apps save whichever roles they
	 *  configure. */
	roles: SavedRoles;
	/** Opaque data of the embedding app, saved and loaded untouched (see SessionStore.setExtra). */
	extra?: Record<string, unknown>;
}

export type SavedRoles = Partial<Record<Role, SavedRole>>;

/** What the web UI shows of a session: replayed to clients on connect after a resume. */
export interface SavedHistory {
	title?: string;
	/** The title was set by /rename. */
	titleManual?: boolean;
	lastTask?: string;
	/** Pull requests the session's agents created, oldest first. */
	prs?: SessionPullRequest[];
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
export function loadSaved(id: string, dir = sessionsDir(), required: readonly Role[] = ["builder"], aliases: Record<string, Role> = {}): SavedSession {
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
	const finish = savedFinish(s.finish);
	if (finish) s.finish = finish;
	else delete s.finish;
	const implementer = parseImplementer(s.implementer);
	if (implementer) s.implementer = implementer;
	else delete s.implementer;
	if (s.research !== true) delete s.research;
	return s;
}

/** A saved finish mode as a current one: the removed plain "commit" mode reads as "multi"; anything unknown is undefined. */
function savedFinish(v: unknown): Finish | undefined {
	if (v === "commit") return "multi";
	return typeof v === "string" && (FINISHES as string[]).includes(v) ? (v as Finish) : undefined;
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

/** A conversation /clear removed from a session. */
export interface ArchivedConversation {
	role: Role;
	clearedAt: string;
	/** The role's backend session id of the cleared conversation, when saved. */
	sessionId?: string;
	spec?: string;
	events: SessionEvent[];
}

/** The conversations a session's /clear archived, oldest first; undefined when there are none or the file can't be read. */
export function loadArchive(id: string, dir = sessionsDir()): { conversations: ArchivedConversation[] } | undefined {
	if (!isValidId(id)) return undefined;
	try {
		const a = JSON.parse(readFileSync(join(dir, `${id}.archive.json`), "utf8")) as { conversations: ArchivedConversation[] };
		return Array.isArray(a?.conversations) ? a : undefined;
	} catch {
		return undefined;
	}
}

const writeAtomic = (file: string, data: unknown, space?: string, mode?: number) => {
	writeFileSync(`${file}.tmp`, JSON.stringify(data, null, space), mode === undefined ? undefined : { mode });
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
		/** Where the transcript's images are saved, once each, instead of inline in history.json. */
		readonly images = new ImageStore(join(dir, "images")),
	) {
		const roles: SavedRoles = {};
		for (const [role, r] of Object.entries(init.roles)) if (r) roles[role] = { ...r };
		this.data = { ...init, updatedAt: new Date().toISOString(), roles };
		if (init.rounds === undefined) delete this.data.rounds;
		if (init.finish === undefined) delete this.data.finish;
		if (init.implementer === undefined) delete this.data.implementer;
		if (!init.research) delete this.data.research;
	}

	get id(): string {
		return this.data.id;
	}

	/** True once any agent has a backend session, i.e. there is something to resume. */
	get started(): boolean {
		return Object.values(this.data.roles).some((r) => !!r?.sessionId);
	}

	setSessionId(role: Role, sessionId: string | undefined) {
		const cur = this.data.roles[role];
		if (!cur || cur.sessionId === sessionId) return;
		cur.sessionId = sessionId;
		delete cur.costUsd; // the cost belongs to the old session
		this.save();
	}

	/** The role's session's cumulative cost; ignored while it has no session. */
	setSessionCost(role: Role, usd: number) {
		const cur = this.data.roles[role];
		if (!cur?.sessionId || cur.costUsd === usd) return;
		cur.costUsd = usd;
		this.save();
	}

	/** Model/effort/rounds/finish/implementer changes. A different backend kind drops the role's session id. rounds and finish
	 *  undefined (a session without the loop) leave them out of the saved file; implementer undefined (a builder
	 *  without implementers, such as agy) keeps the saved one. Returns whether anything changed. */
	update(roles: Partial<Record<Role, { spec: string; effort?: Effort }>>, rounds?: number, finish?: Finish, implementer?: ImplementerSettings): boolean {
		const cur = this.data.implementer;
		let changed = rounds !== this.data.rounds || finish !== this.data.finish || (!!implementer && (implementer.model !== cur?.model || implementer.effort !== cur?.effort));
		if (rounds === undefined) delete this.data.rounds;
		else this.data.rounds = rounds;
		if (finish === undefined) delete this.data.finish;
		else this.data.finish = finish;
		if (implementer) this.data.implementer = { ...implementer };
		for (const [role, next] of Object.entries(roles)) {
			if (!next) continue;
			const saved = (this.data.roles[role] ??= { spec: next.spec, effort: next.effort });
			if (saved.spec === next.spec && saved.effort === next.effort) continue;
			if (parseModelSpec(saved.spec).kind !== parseModelSpec(next.spec).kind) {
				saved.sessionId = undefined;
				delete saved.costUsd;
			}
			saved.spec = next.spec;
			saved.effort = next.effort;
			changed = true;
		}
		if (changed) this.save();
		return changed;
	}

	/** The launch's Loop on/off, so --resume starts with it. */
	/** Research mode of the session (saved as true while on, left out otherwise); not a workspace preference. */
	setResearch(on: boolean) {
		if (!!this.data.research === on) return;
		if (on) this.data.research = true;
		else delete this.data.research;
		this.save();
	}

	/** YOLO of the session (/yolo): saved while it is on or off, so a resume restores it; not a workspace preference. */
	setYolo(on: boolean) {
		if (!!this.data.yolo === on) return;
		this.data.yolo = on;
		this.save();
	}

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

	/** Writes the session file; before a backend session has started only with `force` (a restart reopening an
	 *  empty session). */
	save(force = false) {
		if (!this.started && !force) return;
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

	/** Appends a cleared conversation to <id>.archive.json (even before the backend session has started). */
	archive(role: Role, events: SessionEvent[]) {
		if (!events.length) return;
		mkdirSync(this.dir, { recursive: true });
		const saved = this.data.roles[role];
		const entry: ArchivedConversation = {
			role,
			clearedAt: new Date().toISOString(),
			...(saved?.sessionId && { sessionId: saved.sessionId }),
			...(saved?.spec && { spec: saved.spec }),
			events: events.map((e) => this.images.putEvent(e)),
		};
		const conversations = loadArchive(this.data.id, this.dir)?.conversations ?? [];
		writeAtomic(join(this.dir, `${this.data.id}.archive.json`), { conversations: [...conversations, entry] });
	}

	/** Writes a pending transcript now (on exit). Nothing is written before a backend session has started, except
	 *  with `force` (a restart reopening an unstarted session, whose /rename or /clear must not be lost). */
	flushHistory(force = false) {
		clearTimeout(this.historyTimer);
		this.historyTimer = undefined;
		const get = this.historySource;
		if (!get || (!this.started && !force)) return;
		this.historySource = undefined;
		mkdirSync(this.dir, { recursive: true });
		const h = get();
		// Image files first, so a saved history never references a missing one.
		writeAtomic(join(this.dir, `${this.data.id}.history.json`), { ...h, events: h.events.map((e) => this.images.putEvent(e)) });
	}
}

/** A launch's saved sessions, resumed together by one id: <sessionsDir>/<id>.workspace.json. */
export interface SavedWorkspace {
	id: string;
	/** Member session ids, the primary (first) session first. */
	sessions: string[];
	/** The launch's page address (a ServerAddress), stored as-is; the CLI checks it before reusing it. */
	server?: unknown;
	/** Absolute paths of the folders that had sessions, in order of first appearance. */
	folders?: string[];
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
	const { folders, ...rest } = w;
	return { ...rest, id, ...(Array.isArray(folders) && { folders: folders.filter((f): f is string => typeof f === "string") }) };
}

/** Writes the launch's workspace file: its open, started sessions' ids, primary first. */
export function saveWorkspace(id: string, sessions: string[], dir = sessionsDir(), server?: unknown, folders?: string[]) {
	mkdirSync(dir, { recursive: true });
	const data: SavedWorkspace = { id, sessions, server, ...(folders?.length && { folders }), updatedAt: new Date().toISOString() };
	// It may hold the page's token: readable by the user only.
	writeAtomic(join(dir, `${id}.workspace.json`), data, "\t", 0o600);
}

/** The command that resumes a saved session; `appName` is the executable's name. */
export const resumeHint = (id: string, appName = "ouroboros") => `To resume this session: ${appName} --resume ${id}`;

/** The model choices and loop configuration last used in one directory (workspace): what a new session there
 *  starts with. */
export interface WorkspacePrefs {
	/** Per role: `kind:model` and effort. */
	roles?: Partial<Record<Role, { spec: string; effort?: Effort }>>;
	rounds?: number;
	finish?: Finish;
	implementer?: ImplementerSettings;
	/** The Loop switch's last position. */
	loopEnabled?: boolean;
}

/** Workspace preferences file: $<APP>_WORKSPACE_PREFS_FILE, else <appHome>/workspace-prefs.json. */
export const workspacePrefsPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_WORKSPACE_PREFS_FILE`] || join(appHome(appName), "workspace-prefs.json");

/** Only well-formed fields of `v`; anything else is dropped. */
function parsePrefs(v: unknown): WorkspacePrefs {
	const out: WorkspacePrefs = {};
	if (!v || typeof v !== "object" || Array.isArray(v)) return out;
	const o = v as Record<string, unknown>;
	if (isValidRounds(o.rounds)) out.rounds = o.rounds;
	const finish = savedFinish(o.finish);
	if (finish) out.finish = finish;
	const implementer = parseImplementer(o.implementer);
	if (implementer) out.implementer = implementer;
	if (typeof o.loopEnabled === "boolean") out.loopEnabled = o.loopEnabled;
	if (o.roles && typeof o.roles === "object" && !Array.isArray(o.roles)) {
		const roles: NonNullable<WorkspacePrefs["roles"]> = {};
		for (const [role, r] of Object.entries(o.roles as Record<string, unknown>)) {
			const x = r as { spec?: unknown; effort?: unknown } | null;
			if (!x || typeof x.spec !== "string" || !x.spec) continue;
			roles[role] = { spec: x.spec, ...(typeof x.effort === "string" && (EFFORTS as readonly string[]).includes(x.effort) && { effort: x.effort as Effort }) };
		}
		if (Object.keys(roles).length) out.roles = roles;
	}
	return out;
}

/** Workspace preferences by absolute directory, saved in one JSON file and shared by every launch. */
export class WorkspacePrefsStore {
	constructor(readonly path = workspacePrefsPath()) {}

	private read(): Record<string, unknown> {
		try {
			const v = JSON.parse(readFileSync(this.path, "utf8"));
			return v && typeof v === "object" && !Array.isArray(v) ? v : {};
		} catch {
			return {}; // missing or unreadable
		}
	}

	/** The saved preferences of directory `cwd`; empty when there are none. */
	get(cwd: string): WorkspacePrefs {
		return parsePrefs(this.read()[cwd]);
	}

	/** Merges the well-formed fields of `patch` into `cwd`'s saved preferences (others are kept) and writes the file. */
	update(cwd: string, patch: WorkspacePrefs) {
		const all = this.read();
		all[cwd] = { ...parsePrefs(all[cwd]), ...parsePrefs(patch) };
		mkdirSync(dirname(this.path), { recursive: true });
		writeAtomic(this.path, all, "\t");
	}
}

/** A session state's model and loop choices, as SessionStore.update takes them. */
const choices = (s: SessionState) => [s.roles, s.rounds, s.finish, s.implementer] as const;

/**
 * Keeps `store` in step with `session`'s model and loop choices, and calls `onChange` with them whenever the
 * user changes one. The store is first seeded from the session's own starting state, whose values are normalised
 * (full `kind:model` specs, backend default efforts), so starting values never count as a change. `guard` runs each
 * save (e.g. to report a failed write). Returns the unsubscribe function.
 */
export function trackChoices(session: Session, store: SessionStore, onChange: (prefs: WorkspacePrefs) => void, guard: (fn: () => void) => void = (fn) => fn()): () => void {
	const initial = session.snapshot();
	guard(() => {
		store.update(...choices(initial));
		store.setResearch(!!initial.research);
		store.setYolo(initial.yolo);
		if (initial.loopEnabled !== undefined) store.setLoopEnabled(initial.loopEnabled);
	});
	// A backend can change its own model (e.g. an automatic fallback). The store follows the actual specs, but the
	// workspace preferences only take a role's spec or effort once the user has chosen it.
	const prefRoles: Partial<Record<Role, { spec: string; effort?: Effort }>> = {};
	for (const [role, r] of Object.entries(initial.roles)) if (r) prefRoles[role] = { spec: r.spec, effort: r.effort };
	let lastPrefs = JSON.stringify([prefRoles, initial.rounds, initial.finish, initial.implementer]);
	let lastLoop = initial.loopEnabled;
	const chosen = { model: new Set<string>(), effort: new Set<string>() };
	return session.subscribe((e) => {
		if (e.type === "info" && e.setting) {
			const [what, role] = e.setting.split(":");
			if (role && (what === "model" || what === "effort")) chosen[what].add(role);
		}
		if (e.type !== "state") return;
		const [roles, rounds, finish, implementer] = choices(e.state);
		const picked = { model: [...chosen.model], effort: [...chosen.effort] };
		chosen.model.clear();
		chosen.effort.clear();
		for (const [role, r] of Object.entries(roles)) {
			if (!r) continue;
			const cur = (prefRoles[role] ??= { spec: r.spec, effort: r.effort });
			if (picked.model.includes(role)) {
				cur.spec = r.spec;
				cur.effort = r.effort;
			} else if (picked.effort.includes(role)) {
				cur.effort = r.effort;
				// agy keeps the effort in the model id: the preferred model at the new effort (even after a fallback hop).
				const agy = cur.spec.startsWith("agy:") ? parseAgyEffort(cur.spec.slice(4)) : undefined;
				if (agy && r.effort) cur.spec = `agy:${agy.base}-${r.effort}`;
			}
		}
		guard(() => {
			// Research mode belongs to the session only: it is saved, but is not a workspace preference.
			store.setResearch(!!e.state.research);
			store.setYolo(e.state.yolo);
			store.update(roles, rounds, finish, implementer);
			// The Loop switch is a workspace preference too, reported on its own.
			if (e.state.loopEnabled !== undefined && e.state.loopEnabled !== lastLoop) {
				lastLoop = e.state.loopEnabled;
				store.setLoopEnabled(lastLoop);
				onChange({ loopEnabled: lastLoop });
			}
			// Compared on their own: a pick of the model a backend already moved to changes the prefs, not the store.
			const prefCopy: typeof prefRoles = {};
			for (const [k, v] of Object.entries(prefRoles)) if (v) prefCopy[k] = { ...v };
			const prefs = { roles: prefCopy, rounds, finish, implementer };
			const key = JSON.stringify([prefs.roles, rounds, finish, implementer]);
			if (key === lastPrefs) return;
			lastPrefs = key;
			onChange(prefs);
		});
	});
}

function read(file: string): { updatedAt?: unknown; sessions?: unknown } | undefined {
	try {
		const v = JSON.parse(readFileSync(file, "utf8"));
		return v && typeof v === "object" ? v : undefined;
	} catch {
		return undefined;
	}
}

function rm(file: string) {
	try {
		unlinkSync(file);
		return true;
	} catch {
		return false;
	}
}

/** Time of the last change: the later of the main file's `updatedAt` and the newest mtime of `files` (the history is
 *  written more often than the main file, so a live session's history keeps it fresh). */
function stamp(main: string, files: string[]): number {
	let newest = Date.parse(String(read(main)?.updatedAt));
	if (!Number.isFinite(newest)) newest = 0;
	for (const f of files) {
		try {
			newest = Math.max(newest, statSync(f).mtimeMs);
		} catch {}
	}
	return newest;
}

/**
 * Deletes saved sessions not touched for `days` days from `dir`: each session's `<id>.json`, `<id>.history.json` and
 * `<id>.archive.json` (age: the later of its `updatedAt` and its files' newest mtime), and `<id>.workspace.json` files of the same
 * age. Never removes an id in `keep`, a session a kept or fresh workspace lists (a workspace is fresh when its file or any session it lists is), or a workspace whose sessions are
 * kept. Other files are left alone, and so is `images/`: it is content-addressed and shared between sessions, so a
 * file there can't be tied to one session. A file that can't be removed is skipped. Returns the removed ids
 * (sessions and workspaces).
 */
export function pruneSessions(days: number, keep: Iterable<string> = [], dir = sessionsDir(), now = Date.now()): string[] {
	const cutoff = now - days * 86_400_000;
	const kept = new Set(keep);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const SUFFIXES = [".json", ".history.json", ".archive.json"];
	const ids = new Set<string>();
	const workspaces = new Set<string>();
	for (const n of names) {
		const w = /^(.+)\.workspace\.json$/.exec(n)?.[1];
		if (w && isValidId(w)) workspaces.add(w);
		else {
			const m = /^(.+?)(\.history|\.archive)?\.json$/.exec(n)?.[1];
			if (m && isValidId(m)) ids.add(m);
		}
	}
	const removed: string[] = [];
	const sessionFiles = (id: string) => SUFFIXES.map((s) => join(dir, `${id}${s}`));
	const sessionFresh = (id: string) => stamp(sessionFiles(id)[0]!, sessionFiles(id)) >= cutoff;
	// Workspaces first: a kept (or fresh) workspace protects the sessions it lists.
	const protectedIds = new Set(kept);
	const oldWorkspaces: string[] = [];
	for (const w of workspaces) {
		const file = join(dir, `${w}.workspace.json`);
		const members = read(file)?.sessions;
		const list = Array.isArray(members) ? members.filter((s): s is string => typeof s === "string") : [];
		if (kept.has(w) || list.some((s) => kept.has(s)) || stamp(file, [file]) >= cutoff || list.some(sessionFresh)) {
			for (const s of list) protectedIds.add(s);
		} else oldWorkspaces.push(w);
	}
	for (const id of ids) {
		if (protectedIds.has(id)) continue;
		if (sessionFresh(id)) continue;
		const files = sessionFiles(id);
		let any = false;
		for (const f of files) if (rm(f)) any = true;
		if (any) removed.push(id);
	}
	for (const w of oldWorkspaces) if (rm(join(dir, `${w}.workspace.json`))) removed.push(w);
	return removed;
}

/** One thing `--resume` accepts, for a picker. */
export interface ResumableEntry {
	/** The id `--resume` takes: the workspace id, or a standalone session's id. */
	id: string;
	kind: "workspace" | "session";
	/** The primary session's title (history title, else first line of lastTask, trimmed), or "" when none. */
	title: string;
	/** Launch directory: the primary session's `root`, else its `cwd`. */
	dir: string;
	/** Number of sessions it would resume (1 for a standalone session). */
	sessions: number;
	/** Last used, ms since epoch: latest of the workspace's updatedAt and its sessions' updatedAt; a missing/invalid
	 *  updatedAt falls back to the file's mtime. */
	updatedAt: number;
}

/** The title and lastTask of a history, read from the first 64 KB of the file: histories reach megabytes, and both are
 *  top-level keys written before `events`. Walks the leading `"key": scalar` pairs, so nothing inside events is seen. */
function historyHead(file: string): { title?: string; lastTask?: string } {
	const buf = Buffer.alloc(65_536);
	let n = 0;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		n = readSync(fd, buf, 0, buf.length, 0);
	} catch {
		return {};
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	const text = buf.toString("utf8", 0, n);
	const out: Record<string, string> = {};
	const open = /\s*\{\s*/y;
	if (!open.test(text)) return {};
	const pair = /"([^"\\]*)"\s*:\s*(?:("(?:[^"\\]|\\.)*")|true|false|null|-?\d[\d.eE+-]*)\s*,?\s*/y;
	pair.lastIndex = open.lastIndex;
	for (let m = pair.exec(text); m; m = pair.exec(text)) {
		if (m[2] !== undefined && (m[1] === "title" || m[1] === "lastTask"))
			try {
				out[m[1]] = JSON.parse(m[2]) as string;
			} catch {}
	}
	return out;
}

const isoMs = (iso: unknown, fallback: () => number) => {
	const t = typeof iso === "string" ? Date.parse(iso) : NaN;
	return Number.isFinite(t) ? t : fallback();
};
const oneLine = (v: string | undefined) => v?.replace(/\s+/g, " ").trim() ?? "";

/** Every saved workspace plus every saved session no workspace lists, newest first. Unreadable/malformed files are skipped. */
export function listResumable(dir = sessionsDir()): ResumableEntry[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const workspaces: string[] = [];
	const sessionIds: string[] = [];
	for (const n of names) {
		const w = /^(.+)\.workspace\.json$/.exec(n)?.[1];
		if (w && isValidId(w)) workspaces.push(w);
		else {
			const m = /^(.+?)(\.history|\.archive)?\.json$/.exec(n);
			if (m && !m[2] && isValidId(m[1]!)) sessionIds.push(m[1]!);
		}
	}
	const mtime = (id: string, suffix: string) => {
		try {
			return statSync(join(dir, `${id}${suffix}`)).mtimeMs;
		} catch {
			return 0;
		}
	};
	const loaded = new Map<string, SavedSession | undefined>();
	const load = (id: string) => {
		if (!loaded.has(id)) {
			let s: SavedSession | undefined;
			try {
				s = loadSaved(id, dir);
			} catch {}
			loaded.set(id, s);
		}
		return loaded.get(id);
	};
	const describe = (primary: SavedSession) => {
		const h = historyHead(join(dir, `${primary.id}.history.json`));
		return { title: oneLine(h.title) || oneLine(h.lastTask), dir: primary.root || primary.cwd };
	};
	const out: ResumableEntry[] = [];
	const listed = new Set<string>();
	for (const id of workspaces) {
		let w: SavedWorkspace | undefined;
		try {
			w = loadWorkspace(id, dir);
		} catch {}
		if (!w) continue;
		for (const s of w.sessions) listed.add(s);
		const members = w.sessions.map(load).filter((s): s is SavedSession => !!s);
		if (!members.length) continue;
		const updatedAt = Math.max(isoMs(w.updatedAt, () => mtime(id, ".workspace.json")), ...members.map((s) => isoMs(s.updatedAt, () => mtime(s.id, ".json"))));
		out.push({ id, kind: "workspace", ...describe(members[0]!), sessions: members.length, updatedAt });
	}
	for (const id of sessionIds) {
		if (listed.has(id)) continue;
		const s = load(id);
		if (!s || !Object.values(s.roles).some((r) => r?.sessionId)) continue;
		out.push({ id, kind: "session", ...describe(s), sessions: 1, updatedAt: isoMs(s.updatedAt, () => mtime(id, ".json")) });
	}
	return out.toSorted((a, b) => b.updatedAt - a.updatedAt);
}
