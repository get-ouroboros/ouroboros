// UI-free session state: the two agents, the loop, permissions, and an event stream with history.

import { resolve as resolvePath } from "node:path";
import { runLoop, type LoopResume } from "./loop.ts";
import { parseFiles, saveFiles, withFileNote } from "./files.ts";
import { parseImages } from "./images.ts";
import type { Usage } from "@zolbooo/ouroboros-protocol/usage";
import type { BtwEvent, PlannerState, RoleState, SessionEvent, SessionState } from "@zolbooo/ouroboros-protocol/events";
import { type AgentEvent, type AgentRole, type Backend, type BackendKind, type BackendOptions, DEFAULTS, type Effort, EFFORTS, FINISHES, type FileRef, type Finish, isValidRounds, type ImageAttachment, type ModelInfo, OTHER_OPTION, type OutstandingQuestion, type PermissionRequest, type Question, type QuestionAnswer, type Role, type RoleInfo, type SessionFeatures, type SessionSummary, type SteerTarget, type TurnResult, defaultFallbacks, imageMimeType, inputPath, isReadTool } from "@zolbooo/ouroboros-protocol/types";

export type { BtwEvent, PlannerState, RoleState, SessionEvent, SessionState };

/** One agent of a session (SessionOptions.roles). */
export interface RoleOption {
	id: AgentRole;
	/** Shown on the page. Default: the id, capitalised. */
	label?: string;
	/** Default true (false for "planner"). Without a pane, the role's turns show in the primary pane. */
	hasPane?: boolean;
	/** `kind:model`. */
	spec: string;
	effort?: Effort;
	/** The user chose this model, so it gets no fallback chain. */
	explicit?: boolean;
	/** Models to try when spec's model is unavailable, while the role runs it. Default: defaultFallbacks(). */
	fallbacks?: string[];
}

const PLANNER = "planner";
const SIMPLIFIER = "simplifier";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** /clear resets both agents (/new opens a new session in the web client instead). */
const isResetCommand = (text: string) => text.trim() === "/clear";


export type BackendFactory = (
	kind: BackendKind,
	opts: Pick<BackendOptions, "role" | "model" | "effort" | "askPermission" | "askQuestion"> & Partial<Pick<BackendOptions, "resumeSessionId" | "forkSession" | "fallbackModels" | "onOutstandingQuestion">> & {
		/** A throwaway side-chat backend (see Session.btw): read-only, never resumes or records the role's saved session. */
		side?: boolean;
	},
) => Backend;

/** How the multi-commit and pull request finishes split changes into commits. */
const ATOMIC_COMMITS =
	"as a series of independent, atomic commits, each with one clearly separated concern: group related changes, " +
	"stage them per commit (e.g. `git add -p` or by path), and give each its own concise message (imperative summary " +
	"of at most 72 characters, optional body). Every commit should make sense on its own. Stage only changes made in " +
	"this session; never stage or revert changes you didn't make, since other sessions may share the directory. " +
	"Follow any commit conventions of the repository or user.";

/** The builder's last turn of a finished loop, by finish mode. */
export const FINISH_PROMPTS: Record<Finish, string> = {
	commit:
		"The loop is finished. If this is a git repository with uncommitted changes from this session, stage only " +
		"those changes (by path, or `git add -p` for files others also touched; never stage or revert changes you didn't " +
		"make, since other sessions may share the directory) and commit them with a concise message: an imperative summary line of at most 72 characters, optionally followed by a blank line " +
		"and a short body. Follow any commit conventions of the repository or user. If the tree is clean or this isn't " +
		"a git repository, do nothing. Reply with one line saying what you did.",
	multi:
		"The loop is finished. If this is a git repository with uncommitted changes from this session, commit them " +
		ATOMIC_COMMITS +
		" If the tree is clean or this isn't a git repository, do nothing. Reply with one line per commit you made.",
	pr:
		"The loop is finished. Deliver the changes as a pull request. If you already opened a pull request earlier in " +
		"this conversation and it is still open (check with `gh pr view <number or branch> --json state`), update it " +
		"instead of opening a new one: switch to its branch if you aren't on it, commit there, push, and don't run " +
		"`gh pr create`; edit its title or body with `gh pr edit` only if they no longer describe the changes. " +
		"Otherwise, if you are on the default branch, create a feature branch first. Commit the changes made in this " +
		"session " +
		ATOMIC_COMMITS +
		" Use a single commit when the changes form one concern. Push the branch with -u and, for a new pull request, " +
		"open it with `gh pr create` and a clear title and body. Reply with the pull request URL. If a step fails, " +
		"stop and say which step failed and why.",
	custom:
		"The loop is finished. Deliver the changes the way the user's original task (repeated below) asks for, for " +
		"example a commit, a pull request, or leaving them uncommitted. When committing, stage only " +
		"changes made in this session, never ones you didn't make. Follow any commit conventions of the repository " +
		"or user. If the task doesn't say how to deliver the changes, do nothing. Reply with one line saying what you " +
		"did (with the pull request URL if you opened one). If a step fails, stop and say which step failed and why.",
};

const FINISH_PHASES: Record<Finish, string> = { commit: "Committing", multi: "Committing", pr: "Opening the pull request", custom: "Delivering the changes" };

/** A session's starting point for a fork of it (Session.forkSource). */
export interface SessionFork {
	/** The source's roles with their current spec and effort (the shape of saved workspace preferences). */
	roles: Partial<Record<AgentRole, { spec: string; effort?: Effort }>>;
	rounds: number;
	finish: Finish;
	/** Per role, the backend conversation to fork. */
	resume: Partial<Record<AgentRole, string>>;
	restore: NonNullable<SessionOptions["restore"]>;
	/** Names the roles whose conversation the fork can't continue (their backend can't fork): they start fresh. */
	note?: string;
}

export interface SessionOptions {
	create: BackendFactory;
	parseSpec: (spec: string) => { kind: BackendKind; model: string };
	cwd: string;
	/** The session's agents, in order; the first with a pane is the primary one (plain chat, the loop's builder,
	 *  titles, plans). The loop's reviewer is the role "simplifier" and plan mode's agent the role "planner".
	 *  When given, builder/simplifier/planner below are ignored. */
	roles?: RoleOption[];
	/** Without roles: the builder (required), and optionally the simplifier. */
	builder?: { spec: string; effort?: Effort };
	simplifier?: { spec: string; effort?: Effort };
	/** Without roles. Default: DEFAULTS.planner (left out when features.plan is false). explicit: the user chose
	 *  this model, so it gets no fallback chain. */
	planner?: { spec: string; effort?: Effort; explicit?: boolean };
	/** Default: loop when there is a simplifier role, plan when there is a planner role. */
	features?: Partial<SessionFeatures>;
	/** Opaque data reported in SessionState.extra (see setExtra). */
	extra?: Record<string, unknown>;
	/** Backend kinds the app supports: listModels probes only these (through `create`, with `side: true`) for
	 *  kinds no role runs yet. Default: claude and agy. */
	kinds?: readonly BackendKind[];
	/** Loop rounds (default DEFAULTS.rounds); only used when features.loop is on. */
	rounds?: number;
	finish?: Finish;
	yolo?: boolean;
	historyLimit?: number;
	/** Writes a short title for the task (see title.ts). Without it the session has no generated title. */
	generateTitle?: (text: string, cwd: string) => Promise<string | undefined>;
	/** Transcript of a resumed session: becomes history() so the page shows it as before the restart. */
	restore?: { events: SessionEvent[]; title?: string; lastTask?: string };
	/** Old role id -> current role id, for transcripts saved before a role was renamed: restore's events are moved
	 *  to the new id. loadSaved takes the same map for the saved session's roles. */
	roleAliases?: Record<string, AgentRole>;
	/** Status of other sessions working in the same directory, or undefined when there are none. Prepended to an
	 *  agent's next prompt whenever it differs from what that agent last saw. */
	peers?: () => string | undefined;
}

/** The model a kind's model-listing probe is created with. */
const PROBE_MODELS: Record<BackendKind, string> = { claude: "claude-opus-5-5", agy: "gemini-4-neon-medium" };

/** Tool events in history that keep their input/output (each up to ~8 KB). */
const DETAILED_TOOL_EVENTS = 500;

/** The planner's first prompt of a plan: the user's request wrapped in planning instructions. */
export const planPrompt = (request: string) =>
	"You are in plan mode. Investigate the codebase to understand what the request below involves; do not modify any " +
	"files. If anything important is ambiguous, ask the user clarifying questions with the AskUserQuestion tool. " +
	"End your reply with a complete, self-contained implementation plan for another agent (the builder) who will " +
	"implement it without seeing this conversation: the goal, the files to change and how, edge cases, and how to " +
	"verify the result.\n\nRequest:\n" +
	request;

/** A follow-up message from the user while refining a plan. */
export const planFollowUpPrompt = (text: string) =>
	`The user replied about the plan:\n${text}\n\nRevise the plan accordingly and end your reply with the complete, updated, self-contained implementation plan.`;

/** What the builder gets when a plan is handed over. */
export const buildPlanPrompt = (plan: string, requests: string[]) =>
	`Implement this plan:\n\n${plan}` + (requests.length ? `\n\nFor context, the user's original request:\n${requests.join("\n\n")}` : "");

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Session {
	private backends = {} as Record<AgentRole, Backend>;
	/** Every agent, in order, with its config. */
	private roleDefs: (RoleOption & { label: string; hasPane: boolean })[];
	/** The roles with a pane. */
	private panes: Role[];
	/** The first pane role: plain chat, the loop's builder, titles, plans. */
	readonly primary: Role;
	readonly features: SessionFeatures;
	private extraData?: Record<string, unknown>;
	/** The builder pane's current (or, when idle, last) turn is the planner's. */
	private planning = false;
	/** What the user wrote to the planner since the last hand-over: the first is the original request. */
	private planRequests: string[] = [];
	/** The latest finished plan, until it is handed over or the conversation resets. */
	private plan?: { text: string; turn: number };
	private running: Record<string, number | undefined> = {};
	private lastTurn: Record<string, number> = {};
	/** Background tasks running now (task id -> its pane role and description); a turn's tasks end with it. */
	private bgTasks = new Map<string, { role: Role; description: string }>();
	private turnSeq = 0;
	private loopCtl?: AbortController;
	/** Set by handOver: the loop's cancelled simplifier turn passes its partial review on. */
	private handingOver = false;
	private permissions = new Map<string, { role: Role; resolve: (allow: boolean) => void }>();
	private permSeq = 0;
	private questions = new Map<string, { role: Role; questions: Question[]; resolve: (answers: QuestionAnswer[] | undefined) => void }>();
	private questionSeq = 0;
	private modelCache: Partial<Record<BackendKind, ModelInfo[]>> = {};
	private listeners = new Set<(e: SessionEvent) => void>();
	private log: SessionEvent[] = [];
	private detailed: SessionEvent[] = []; // logged tool events that still carry input/output
	/** Steers the backend could not take mid-turn; prepended to the role's next prompt. */
	private steerQueue: Record<string, { id: string; text: string; images?: ImageAttachment[]; plain?: boolean }[]> = {};
	/** Messages sent with /after: each role gets them as a turn of its own once the loop (or its running turn) ends. */
	private afterQueue: Record<string, { id: string; text: string; images?: ImageAttachment[] }[]> = {};
	/** Questions agents queued with submit_question; emitted once the loop (or the turn, with no loop) ends. */
	private outstanding: OutstandingQuestion[] = [];
	private steerSeq = 0;
	/** Last id given to an editable chat message (SessionEvent mid). */
	private msgSeq = 0;
	/** Set by sendNow: the interrupted chat turn is followed by one carrying the queued steers. */
	private sendNowPending: Record<string, boolean> = {};
	/** Where the last loop was stopped, for continueLoop. Cleared when the conversation it belongs to changes. */
	private interrupted?: { task?: string; finishTask?: string; resume: LoopResume };
	private historyLimit: number;
	/** Absolute paths of image files an agent read this session: the only files the server serves as previews. */
	private readImages = new Set<string>();
	private usage: Partial<Record<AgentRole, Usage>> = {};
	private usageTimer?: ReturnType<typeof setInterval>;
	private usageSeq: Record<string, number> = {};
	rounds: number;
	finish: Finish;
	lastTask?: string;
	lastBuilderText?: string;
	title?: string;
	/** Bumped on reset so a title generated for the old conversation is dropped. */
	private titleSeq = 0;
	private titleRequested = false;
	/** Open side chats, one per role; each has its own throwaway backend. */
	private btws: Partial<Record<Role, { backend: Backend; busy: boolean }>> = {};
	private btwListeners = new Set<(e: BtwEvent) => void>();
	/** The peer note each role last received (see SessionOptions.peers). */
	private peersSeen: Partial<Record<AgentRole, string>> = {};

	constructor(private o: SessionOptions) {
		this.rounds = o.rounds ?? DEFAULTS.rounds;
		this.finish = o.finish ?? DEFAULTS.finish;
		this.historyLimit = o.historyLimit ?? 5000;
		this.extraData = o.extra;
		this.roleDefs = roleOptions(o).map((r) => ({ ...r, label: r.label ?? cap(r.id), hasPane: r.hasPane ?? r.id !== PLANNER }));
		const ids = this.roleDefs.map((r) => r.id);
		if (new Set(ids).size !== ids.length) throw new Error("Role ids must be unique.");
		this.panes = this.roleDefs.filter((r) => r.hasPane).map((r) => r.id);
		if (!this.panes.length) throw new Error("A session needs at least one role with a pane.");
		this.primary = this.panes[0]!;
		const has = (id: string) => ids.includes(id);
		this.features = { loop: o.features?.loop ?? (has(SIMPLIFIER) && this.primary !== SIMPLIFIER), plan: o.features?.plan ?? (has(PLANNER) && this.primary !== PLANNER) };
		if (this.features.loop && (!this.panes.includes(SIMPLIFIER) || this.primary === SIMPLIFIER)) throw new Error('The loop needs a "simplifier" pane role besides the primary one.');
		if (this.features.plan && (!has(PLANNER) || this.primary === PLANNER)) throw new Error('Plan mode needs a "planner" role besides the primary one.');
		for (const r of this.panes) {
			this.lastTurn[r] = 0;
			this.steerQueue[r] = [];
			this.afterQueue[r] = [];
			this.sendNowPending[r] = false;
		}
		for (const cfg of this.roleDefs) {
			this.usageSeq[cfg.id] = 0;
			const { kind, model } = o.parseSpec(cfg.spec);
			this.backends[cfg.id] = this.make(cfg.id, kind, model, cfg.effort, !cfg.explicit);
		}
		if (o.restore) this.restore(o.restore);
	}

	private config(role: AgentRole) {
		const cfg = this.roleDefs.find((r) => r.id === role);
		if (!cfg) throw new Error(`Unknown role "${role}".`);
		return cfg;
	}

	/** Every agent's id, in order. */
	get agentIds(): AgentRole[] {
		return this.roleDefs.map((r) => r.id);
	}

	/** Throws for anything but one of the session's pane roles. */
	private assertPane(role: Role) {
		if (!this.panes.includes(role)) throw new Error(`Unknown role "${role}".`);
	}

	private assertLoop() {
		if (!this.features.loop) throw new Error("The loop is turned off for this session.");
	}

	private assertPlan() {
		if (!this.features.plan) throw new Error("Plan mode is turned off for this session.");
	}

	/** The pane an agent's events show in: its own, or the primary one. */
	private paneOf(role: AgentRole): Role {
		return this.panes.includes(role) ? role : this.primary;
	}

	/** Opaque data of the embedding app, reported in SessionState.extra. */
	get extra(): Record<string, unknown> | undefined {
		return this.extraData;
	}

	/** Replaces the opaque extra data and broadcasts the new state. */
	setExtra(extra: Record<string, unknown> | undefined) {
		this.extraData = extra;
		this.emitState();
	}

	/** Loads a saved transcript. Whatever was still open when it was saved (turns, permission prompts, questions)
	 *  is closed, and id counters continue past the saved ones so new turns and prompts don't collide. */
	private restore(r: NonNullable<SessionOptions["restore"]>) {
		this.title = r.title;
		this.titleRequested = !!r.title;
		this.lastTask = r.lastTask;
		const open = new Map<number, Role>();
		const pending = new Map<string, "permission" | "question">();
		const seq = (id: string) => Number(id.slice(1)) || 0;
		const aliases = this.o.roleAliases ?? {};
		for (const raw of r.events) {
			if (raw.type === "state") continue;
			// Events saved under a renamed role (SessionOptions.roleAliases) move to its new id.
			const alias = "role" in raw && raw.role !== undefined ? aliases[raw.role] : undefined;
			const e = alias ? ({ ...raw, role: alias } as SessionEvent) : raw;
			this.log.push(e);
			if (e.type === "turn-start") {
				open.set(e.turn, e.role);
				this.turnSeq = Math.max(this.turnSeq, e.turn);
				if (e.role in this.lastTurn) this.lastTurn[e.role] = e.turn;
			} else if (e.type === "turn-end") open.delete(e.turn);
			else if (e.type === "permission") {
				pending.set(e.id, "permission");
				this.permSeq = Math.max(this.permSeq, seq(e.id));
			} else if (e.type === "question") {
				pending.set(e.id, "question");
				this.questionSeq = Math.max(this.questionSeq, seq(e.id));
			} else if (e.type === "permission-resolved" || e.type === "question-resolved") pending.delete(e.id);
			else if (e.type === "user" && e.source === "steer") this.steerSeq = Math.max(this.steerSeq, seq(e.id));
			else if (e.type === "user" && e.source === "chat" && e.mid) this.msgSeq = Math.max(this.msgSeq, seq(e.mid));
			else if (e.type === "agent" && e.event.type === "tool") {
				if (e.event.input !== undefined || e.event.output !== undefined) this.detailed.push(e);
				const path = isReadTool(e.event.name) ? inputPath(e.event.input) : undefined;
				if (path && imageMimeType(path)) this.readImages.add(resolvePath(this.o.cwd, path));
			}
		}
		for (const [id, kind] of pending)
			this.log.push(kind === "permission" ? { type: "permission-resolved", id, allow: false } : { type: "question-resolved", id });
		for (const [turn, role] of open) this.log.push({ type: "turn-end", role, turn, stopReason: "cancelled" });
		if (this.log.length > this.historyLimit) this.log.splice(0, this.log.length - this.historyLimit);
	}

	// --- events ---

	subscribe(fn: (e: SessionEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	subscribeBtw(fn: (e: BtwEvent) => void): () => void {
		this.btwListeners.add(fn);
		return () => this.btwListeners.delete(fn);
	}

	private emitBtw(e: BtwEvent) {
		for (const fn of this.btwListeners) fn(e);
	}

	/** Past events (state events excluded). Consecutive text deltas are merged. */
	history(): SessionEvent[] {
		return [...this.log];
	}

	private emit(e: SessionEvent) {
		for (const fn of this.listeners) fn(e);
		if (e.type === "state") return;
		const last = this.log.at(-1);
		if (
			e.type === "agent" &&
			(e.event.type === "text" || e.event.type === "thinking") &&
			last?.type === "agent" &&
			last.turn === e.turn &&
			last.event.type === e.event.type &&
			last.event.parentId === e.event.parentId
		) {
			const event = { ...e.event, text: (last.event as { text: string }).text + e.event.text };
			this.log[this.log.length - 1] = { ...last, event };
			return;
		}
		this.log.push(e);
		if (e.type === "agent" && e.event.type === "tool" && (e.event.input !== undefined || e.event.output !== undefined)) {
			// Tool inputs/outputs are large: keep them only on the most recent calls.
			this.detailed.push(e);
			for (const old of this.detailed.splice(0, Math.max(0, this.detailed.length - DETAILED_TOOL_EVENTS))) {
				const i = this.log.indexOf(old);
				if (i >= 0 && old.type === "agent" && old.event.type === "tool") {
					const { input: _i, output: _o, ...rest } = old.event;
					this.log[i] = { ...old, event: rest };
				}
			}
		}
		if (this.log.length > this.historyLimit) this.log.splice(0, this.log.length - this.historyLimit);
	}

	/** An image file an agent read (path as given in the tool input), with its MIME type; undefined for anything else. */
	readImage(path: string): { path: string; mimeType: string } | undefined {
		const abs = resolvePath(this.o.cwd, path);
		return this.readImages.has(abs) ? { path: abs, mimeType: imageMimeType(abs)! } : undefined;
	}

	snapshot(): SessionState {
		const info = (role: AgentRole) => {
			const b = this.backends[role];
			return {
				kind: b.kind,
				model: b.getModel(),
				spec: `${b.kind}:${b.getModel()}`,
				effort: b.getEffort(),
				effortSupported: b.kind === "claude" || b.getEffort() !== undefined,
				usage: this.usage[role],
			};
		};
		const roles: Partial<Record<Role, RoleState>> = {};
		for (const role of this.panes) roles[role] = { ...info(role), turn: this.running[role] };
		const planner: PlannerState | undefined = this.backends[PLANNER] && { ...info(PLANNER), busy: this.planningNow, planTurn: this.plan?.turn };
		return {
			cwd: this.o.cwd,
			yolo: !!this.o.yolo,
			busy: this.busy,
			...(this.features.loop && {
				rounds: this.rounds,
				finish: this.finish,
				loop: !!this.loopCtl,
				canContinueLoop: !this.loopCtl && !!this.interrupted,
				canHandOver: !!this.loopCtl && this.running[SIMPLIFIER] !== undefined,
			}),
			lastTask: this.lastTask,
			title: this.title,
			roles,
			...(planner && { planner }),
			agents: this.roleDefs.map(({ id, label, hasPane }): RoleInfo => {
				const primary = id === this.primary;
				return { id, label, hasPane, primary };
			}),
			features: { ...this.features },
			...(this.extraData && { extra: this.extraData }),
		};
	}

	/**
	 * What a fork of this session starts from (SessionManager.fork): every role's current model and effort, the
	 * backend conversation to fork where the role's backend can fork one (Claude; other kinds start fresh and are
	 * named in `note`), the loop settings and the transcript. Works mid-turn: a Claude fork continues from the
	 * last message the SDK has saved, and the fork's restore closes turns that were still open.
	 */
	forkSource(): SessionFork {
		const roles: SessionFork["roles"] = {};
		const resume: SessionFork["resume"] = {};
		const unforked: string[] = [];
		for (const def of this.roleDefs) {
			const b = this.backends[def.id];
			const sessionId = b.kind === "claude" ? b.currentSessionId?.() : undefined;
			// A Claude role without a conversation never ran, so it loses nothing; other kinds can't fork theirs.
			if (b.kind !== "claude" && this.turnSeq > 0) unforked.push(def.label);
			roles[def.id] = { spec: `${b.kind}:${b.getModel()}`, effort: b.getEffort() };
			if (sessionId) resume[def.id] = sessionId;
		}
		const one = unforked.length === 1;
		const note = unforked.length ? `${unforked.join(" and ")} can't fork ${one ? "its" : "their"} conversation and start${one ? "s" : ""} fresh.` : undefined;
		return { roles, rounds: this.rounds, finish: this.finish, resume, restore: { events: this.history(), title: this.title, lastTask: this.lastTask }, ...(note && { note }) };
	}

	/** The session's sidebar entry, less its id. */
	summary(): Omit<SessionSummary, "id"> {
		return {
			cwd: this.o.cwd,
			title: this.title,
			lastTask: this.lastTask,
			busy: this.busy,
			// Whether the primary agent is the one running (or none is), for the sidebar's indicator colour.
			busyPrimary: this.running[this.primary] !== undefined || !this.panes.some((r) => this.running[r] !== undefined),
			planning: this.planningNow,
			planReady: this.plan !== undefined,
			...(this.runningTasks && { tasks: this.runningTasks }),
			waiting: this.waiting,
			// turnSeq is restored from saved turns and never reset, so log trimming can't make a session look empty.
			...(this.turnSeq === 0 && { empty: true as const }),
		};
	}

	private emitState() {
		this.emit({ type: "state", state: this.snapshot() });
	}

	/** Whether the planner is the agent running now, for the sidebar's indicator colour. */
	get planningNow(): boolean {
		return this.planning && this.running[this.primary] !== undefined;
	}

	/** What the agents wait on the user for: an unanswered question (shown first) or permission request. */
	get waiting(): "question" | "permission" | undefined {
		return this.questions.size ? "question" : this.permissions.size ? "permission" : undefined;
	}

	get busy(): boolean {
		return !!this.loopCtl || this.panes.some((r) => this.running[r] !== undefined);
	}

	// --- turns ---

	/** fallbacks: false for an explicitly chosen model, which gets no fallback chain. */
	private make(role: AgentRole, kind: BackendKind, model: string, effort?: Effort, fallbacks = true): Backend {
		const own = this.roleDefs.find((r) => r.id === role)?.fallbacks;
		const fallbackModels = fallbacks ? (own ? [...own] : defaultFallbacks(role, kind, model)) : undefined;
		return this.o.create(kind, {
			role,
			model,
			...(fallbackModels && { fallbackModels }),
			effort: kind === "claude" ? effort : undefined,
			askPermission: (req) => this.askPermission(this.paneOf(role), req),
			askQuestion: (questions) => this.askQuestion(this.paneOf(role), questions),
			onOutstandingQuestion: (q) => void this.outstanding.push(q),
		});
	}

	/** agent: planner runs the turn in the builder pane (plan mode). */
	private beginTurn(agent: AgentRole): number {
		const role = this.paneOf(agent);
		const planner = agent === PLANNER && role !== agent;
		if (role === SIMPLIFIER) this.handingOver = false;
		if (role === this.primary) this.planning = planner;
		const turn = ++this.turnSeq;
		this.running[role] = turn;
		this.lastTurn[role] = turn;
		this.emit({ type: "turn-start", role, turn, ...(planner && { agent: "planner" as const, model: `${this.backends[PLANNER]!.kind}:${this.backends[PLANNER]!.getModel()}` }) });
		this.emitState();
		return turn;
	}

	private endTurn(role: Role, result: TurnResult) {
		const turn = this.running[role];
		if (turn === undefined) return;
		this.running[role] = undefined;
		for (const [id, t] of this.bgTasks) if (t.role === role) this.bgTasks.delete(id);
		if (role === this.primary && this.planning) {
			if (result.text.trim() && result.stopReason !== "cancelled" && result.stopReason !== "error") this.plan = { text: result.text, turn };
		} else if (role === this.primary && result.text.trim()) this.lastBuilderText = result.text;
		this.emit({ type: "turn-end", role, turn, stopReason: result.stopReason, costUsd: result.costUsd });
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(this.agentOf(role));
	}

	/** The backend running (or that last ran) the role's pane turns: the planner's after a plan-mode turn. */
	private active(role: Role): Backend {
		return this.backends[this.agentOf(role)]!;
	}

	/** The agent running the role's pane turns: the planner in the primary pane during plan mode. */
	private agentOf(role: Role): AgentRole {
		return role === this.primary && this.planning ? PLANNER : role;
	}

	// --- usage ---

	/** Poll each backend's plan usage now and every intervalMs; also refreshed after each turn and model change. */
	startUsagePolling(intervalMs = 60_000) {
		if (this.usageTimer) return;
		this.usageTimer = setInterval(() => this.agentIds.forEach((r) => void this.refreshUsage(r)), intervalMs);
		(this.usageTimer as { unref?: () => void }).unref?.();
		this.agentIds.forEach((r) => void this.refreshUsage(r));
	}

	stopUsagePolling() {
		clearInterval(this.usageTimer);
		this.usageTimer = undefined;
	}

	/** Failures leave the last reading in place. A reading for a backend or model replaced meanwhile is dropped. */
	async refreshUsage(role: AgentRole): Promise<void> {
		const b = this.backends[role];
		if (!b?.usage) return;
		const seq = (this.usageSeq[role] = (this.usageSeq[role] ?? 0) + 1);
		const model = b.getModel();
		const u = await b.usage().catch(() => undefined);
		if (seq !== this.usageSeq[role] || this.backends[role] !== b || b.getModel() !== model || !u) return;
		this.usage[role] = { ...u, fetchedAt: Date.now() };
		this.emitState();
	}

	private onAgentEvent(role: Role, event: AgentEvent) {
		if (event.type === "tool" && isReadTool(event.name)) {
			const path = inputPath(event.input);
			if (path && imageMimeType(path)) this.readImages.add(resolvePath(this.o.cwd, path));
		}
		this.emit({ type: "agent", role, turn: this.running[role] ?? this.lastTurn[role], event });
		if (event.type === "task") {
			const had = this.bgTasks.size;
			if (event.status === "running") this.bgTasks.set(event.id, { role, description: event.description });
			else this.bgTasks.delete(event.id);
			if (this.bgTasks.size !== had) this.emitState();
		}
	}

	/** How many background tasks are running, for the sidebar. */
	get runningTasks(): number {
		return this.bgTasks.size;
	}

	/** Stop a running background task of the role's turn; its final task event follows. With a message (for a
	 *  stopped subagent), the message then goes to the role's main agent like a composer message, behind a note naming
	 *  the stopped task. */
	async stopTask(role: Role, taskId: string, message?: string): Promise<void> {
		this.assertPane(role);
		const task = this.bgTasks.get(taskId);
		if (task?.role !== role) throw new Error("That task is no longer running.");
		const b = this.active(role);
		if (!b.stopTask) throw new Error(`The ${role}'s backend can't stop tasks.`);
		const text = message?.trim();
		await b.stopTask(taskId);
		if (!text) return;
		const note = stoppedNote(task.description || taskId, text);
		// The turn usually keeps running (the model is told the task stopped); if it ended meanwhile, start one.
		if (this.running[role] !== undefined) return this.steer(role, text, undefined, undefined, note);
		return this.chat(role, note);
	}

	/** duringLoop: also allowed while a loop runs, between the role's turns. */
	private assertIdle(agent: AgentRole, duringLoop = false) {
		const role = this.paneOf(agent);
		if (this.loopCtl && !duringLoop) throw new Error("A loop is running. Stop it or wait for it to finish.");
		if (this.running[role] !== undefined) throw new Error(`The ${role} is busy.`);
	}

	/** Throws a readable error when the role's model cannot take images. */
	private async checkImages(role: AgentRole, images: ImageAttachment[] | undefined) {
		const b = this.backends[role];
		if (images?.length && b.supportsImages && !(await b.supportsImages())) {
			throw new Error(`The ${role}'s model (${b.kind}:${b.getModel()}) does not accept images. Remove them or switch models.`);
		}
	}

	/** with: a model spec and/or effort to switch the role to first (a resend with other settings). */
	async chat(role: Role, text: string, rawImages?: unknown, with_?: { spec?: string; effort?: Effort }, rawFiles?: unknown): Promise<void> {
		this.assertPane(role);
		if (with_?.spec !== undefined || with_?.effort !== undefined) {
			if (!text.trim() && !parseImages(rawImages) && !parseFiles(rawFiles, this.o.cwd)) throw new Error("Empty message.");
			this.assertIdle(role);
			const b = this.backends[role]!;
			if (with_.spec !== undefined && with_.spec.trim() !== `${b.kind}:${b.getModel()}`) await this.setModel(role, with_.spec);
			if (with_.effort !== undefined && with_.effort !== this.backends[role]!.getEffort()) await this.setEffort(role, with_.effort);
		}
		return this.acceptChat(role, text, rawImages, rawFiles, (images, files) => this.chatTurn(role, withFileNote(text, files), images));
	}

	/** The shared start of chat and planChat: validates the message (a reset command just resets), checks its
	 *  images against the agent's model, saves its files, shows it, requests a title, then runs the turn. Without
	 *  images or files nothing is awaited before run, so the turn starts synchronously. */
	private async acceptChat(
		agent: AgentRole,
		text: string,
		rawImages: unknown,
		rawFiles: unknown,
		run: (images?: ImageAttachment[], files?: FileRef[]) => Promise<void>,
	): Promise<void> {
		const images = parseImages(rawImages);
		const pending = parseFiles(rawFiles, this.o.cwd);
		if (!text.trim() && !images && !pending) throw new Error("Empty message.");
		if (isResetCommand(text) && !images && !pending) return this.reset();
		this.assertIdle(agent);
		if (images) {
			await this.checkImages(agent, images);
			this.assertIdle(agent);
		}
		let files: FileRef[] | undefined;
		if (pending) {
			files = await saveFiles(pending, this.o.cwd);
			this.assertIdle(agent);
		}
		const role = this.paneOf(agent);
		// A message to the pane's own agent can be edited later: note where its conversation stood before it.
		const checkpoint = agent === role ? this.backends[agent]!.checkpoint?.() : undefined;
		this.emit({ type: "user", role, text, source: "chat", ...(images && { images }), ...(files && { files }), ...(checkpoint !== undefined && { mid: `m${++this.msgSeq}`, checkpoint }) });
		if (role === this.primary) this.requestTitle(text);
		await run(images, files);
	}

	/** agent: planner runs the turn in the builder pane (plan mode). */
	private async chatTurn(agent: AgentRole, text: string, images?: ImageAttachment[]): Promise<void> {
		this.beginTurn(agent);
		const role = this.paneOf(agent);
		let stopReason = "error";
		try {
			const p = this.withNotes(role, text, images, agent);
			const result = await this.backends[agent]!.send(p.prompt, (e) => this.onAgentEvent(role, e), p.images);
			stopReason = result.stopReason;
			this.endTurn(role, result);
		} catch (e) {
			this.endTurn(role, { text: "", stopReason: "error" });
			this.emit({ type: "error", role, message: errorText(e) });
		}
		// Steers that arrived during a chat turn and could not be injected get their own turn,
		// unless the user stopped it (not via Send now); then they wait for the next prompt.
		const now = this.sendNowPending[role];
		this.sendNowPending[role] = false;
		if ((stopReason !== "cancelled" || now) && !this.loopCtl && this.running[role] === undefined && this.steerQueue[role]!.length) {
			await this.chatTurn(agent, "");
		}
		this.flushQuestions();
		await this.flushAfter(role, stopReason === "cancelled");
	}

	/** Emit the questions agents queued, one event per pane, once no loop and no turn is running. */
	private flushQuestions(): void {
		if (this.busy || !this.outstanding.length) return;
		const byPane = new Map<Role, OutstandingQuestion[]>();
		for (const q of this.outstanding.splice(0)) {
			const role = this.paneOf(q.role);
			byPane.set(role, [...(byPane.get(role) ?? []), q]);
		}
		for (const [role, questions] of byPane) this.emit({ type: "outstanding-questions", role, questions });
	}

	/** Deliver the role's /after messages: as a turn of their own, or, when the user stopped the work, as queued
	 *  steers for the role's next prompt. */
	private async flushAfter(role: Role, stopped: boolean): Promise<void> {
		if (this.loopCtl || this.running[role] !== undefined) return;
		const items = this.afterQueue[role]!.splice(0);
		if (!items.length) return;
		this.steerQueue[role]!.push(...items.map((n) => ({ ...n, plain: !stopped })));
		if (!stopped) await this.chatTurn(this.agentOf(role), "");
	}

	get cwd(): string {
		return this.o.cwd;
	}

	/**
	 * Replaces an earlier chat message of the role: its agent is rewound to just before the message, the message and
	 * everything after it leave the role's transcript (and the saved history), and text is sent in its place (with
	 * the original images). The role must be idle: rewinding a conversation the agent is still writing to would race it.
	 */
	async edit(role: Role, mid: string, text: string): Promise<void> {
		this.assertPane(role);
		if (!text.trim()) throw new Error("Empty message.");
		this.assertIdle(role);
		const old = this.log.find((e) => e.type === "user" && e.source === "chat" && e.role === role && e.mid === mid);
		if (old?.type !== "user" || old.source !== "chat" || !old.checkpoint) throw new Error("That message can no longer be edited.");
		const b = this.backends[role]!;
		if (!b.rewind) throw new Error(`The ${role}'s backend cannot rewind its conversation.`);
		await b.rewind(old.checkpoint);
		this.assertIdle(role);
		const i = this.log.indexOf(old);
		if (i < 0) throw new Error("That message can no longer be edited.");
		// Later events of other panes stay; role-less ones (loop phases, notes for every pane) go, except the
		// resolutions of other panes' prompts.
		const keep = (e: SessionEvent) => ("role" in e && e.role !== undefined ? e.role !== role : e.type === "permission-resolved" || e.type === "question-resolved");
		this.log = [...this.log.slice(0, i), ...this.log.slice(i + 1).filter(keep)];
		this.detailed = this.detailed.filter((e) => this.log.includes(e));
		this.steerQueue[role] = [];
		this.afterQueue[role] = [];
		this.interrupted = undefined;
		delete this.peersSeen[role];
		if (role === this.primary) {
			this.clearPlan();
			this.planning = false;
			this.lastBuilderText = undefined;
		}
		// Live clients only: the log no longer holds the message, so a replay needs no marker.
		const rewound: SessionEvent = { type: "rewound", role, mid };
		for (const fn of this.listeners) fn(rewound);
		this.emitState();
		await this.chat(role, text, old.images, undefined, old.files);
	}

	/** Prepends the peer-session note when it changed since the role last saw it. */
	private withPeers(role: AgentRole, prompt: string): string {
		const note = this.o.peers?.();
		if (note === this.peersSeen[role]) return prompt;
		this.peersSeen[role] = note;
		return note ? `${note}\n\n${prompt}` : prompt;
	}

	/** Prepend queued steers (and their images) and the peer note to a prompt and clear the queue. With an empty
	 *  prompt, just the notes. */
	private withNotes(role: Role, prompt: string, images?: ImageAttachment[], agent: AgentRole = role): { prompt: string; images?: ImageAttachment[] } {
		const notes = this.steerQueue[role]!.splice(0);
		if (notes.length) {
			this.emit({ type: "steer-delivered", role, ids: notes.map((n) => n.id), ...this.turnOf(role) });
			const head = notes
				.map((n) => (n.plain ? n.text : `Note from the user, sent while you were working:\n${n.text || "(images only)"}${n.images ? ` [${n.images.length} image${n.images.length === 1 ? "" : "s"} attached]` : ""}`))
				.join("\n\n");
			const all = [...notes.flatMap((n) => n.images ?? []), ...(images ?? [])];
			prompt = prompt ? `${head}\n\n${prompt}` : head;
			images = all.length ? all : undefined;
		}
		return { prompt: this.withPeers(agent, prompt), images };
	}

	/** Send a message to a role whose turn is running, or that is waiting for its next turn in a loop: injected if the
	 *  backend can take it mid-turn, else queued for the role's next prompt. */
	async steer(role: Role, text: string, rawImages?: unknown, rawTo?: unknown, prompt?: string, rawFiles?: unknown): Promise<void> {
		this.assertPane(role);
		const images = parseImages(rawImages);
		const to = parseSteerTarget(rawTo);
		text = text.trim();
		const pending = parseFiles(rawFiles, this.o.cwd);
		if (!text && !images && !pending) throw new Error("Empty message.");
		const idle = this.running[role] === undefined;
		if (idle && !this.loopCtl) throw new Error(`The ${role} is not working; send a normal message.`);
		const agent = this.agentOf(role);
		if (images) await this.checkImages(agent, images);
		const files = await saveFiles(pending, this.o.cwd);
		const id = `s${++this.steerSeq}`;
		const b = this.active(role);
		const extra = { ...(images && { images }), ...(files && { files }), ...(to && { to }) };
		// The backend gets the forwarding request; the transcript keeps the user's own words.
		prompt ??= to ? forwardNote(to, withFileNote(text, files)) : withFileNote(text, files);
		const steered = b.steer && !idle ? await b.steer(prompt, images).catch(() => false as const) : false;
		if (steered) {
			const tracked = typeof steered === "object";
			this.emit({ type: "user", role, text, source: "steer", id, queued: false, ...this.turnOf(role), ...extra, ...(tracked && { tracked }) });
			// Runs after the emit above even if the model already received it.
			if (tracked) void steered.delivered.then((ok) => this.emit(ok ? { type: "steer-delivered", role, ids: [id] } : { type: "steer-undelivered", role, id }));
			return;
		}
		this.steerQueue[role]!.push({ id, text: prompt, ...(images && { images }) });
		this.emit({ type: "user", role, text, source: "steer", id, queued: true, ...this.turnOf(role), ...extra });
		// The turn may have ended while we waited on the backend: start the follow-up now.
		if (!this.loopCtl && this.running[role] === undefined) await this.chatTurn(agent, "");
	}

	/** /after: queue a message for the role to get as a turn of its own once the loop (or its running turn) ends.
	 *  Sent at once as a chat message when nothing is running. */
	async after(role: Role, text: string, rawImages?: unknown, rawFiles?: unknown): Promise<void> {
		this.assertPane(role);
		const images = parseImages(rawImages);
		text = text.trim();
		const pending = parseFiles(rawFiles, this.o.cwd);
		if (!text && !images && !pending) throw new Error("Empty message.");
		if (!this.loopCtl && this.running[role] === undefined) return this.chat(role, text, images, undefined, rawFiles);
		if (images) await this.checkImages(this.agentOf(role), images);
		const files = await saveFiles(pending, this.o.cwd);
		const id = `s${++this.steerSeq}`;
		this.afterQueue[role]!.push({ id, text: withFileNote(text, files), ...(images && { images }) });
		this.emit({ type: "user", role, text, source: "steer", id, queued: true, after: true, ...this.turnOf(role), ...(images && { images }), ...(files && { files }) });
		// The work may have ended while the images were checked.
		await this.flushAfter(role, false);
	}

	/** { turn } for the role's running turn, or nothing when it is idle. */
	private turnOf(role: Role): { turn?: number } {
		const turn = this.running[role];
		return turn === undefined ? {} : { turn };
	}

	/** Withdraw a queued steer that has not been delivered yet. Steers the backend took mid-turn are already
	 *  in the agent's input and can't be withdrawn. */
	cancelSteer(role: Role, id: string): void {
		this.assertPane(role);
		const queue = [this.steerQueue[role]!, this.afterQueue[role]!].find((q) => q.some((n) => n.id === id));
		if (!queue) throw new Error("That message was already sent.");
		queue.splice(queue.findIndex((n) => n.id === id), 1);
		this.emit({ type: "steer-cancelled", role, id });
	}

	/** Deliver the role's queued steers now: interrupt its running chat turn and start one with them. */
	async sendNow(role: Role): Promise<void> {
		this.assertPane(role);
		if (this.loopCtl) throw new Error("A loop is running; queued messages go with the role's next loop prompt.");
		if (!this.steerQueue[role]!.length) throw new Error("Nothing is waiting to be sent.");
		if (this.running[role] === undefined) return this.chatTurn(this.agentOf(role), "");
		this.sendNowPending[role] = true;
		await this.active(role).interrupt();
	}

	/** The role's backend, with queued steers prepended to each prompt (for the loop). images go with the first prompt. */
	private withSteers(role: Role, images?: ImageAttachment[]): Pick<Backend, "send" | "interrupt"> {
		// Looked up per call: the simplifier's model can change between loop turns.
		return {
			send: (prompt: string, onEvent: (e: AgentEvent) => void) => {
				const p = this.withNotes(role, prompt, images);
				images = undefined;
				return this.backends[role]!.send(p.prompt, onEvent, p.images);
			},
			interrupt: () => this.backends[role]!.interrupt(),
		};
	}

	/** One more builder turn that commits, opens a pull request, or does what the task asked, per the finish setting. */
	private async finishTurn(signal: AbortSignal, task?: string): Promise<void> {
		if (signal.aborted) return;
		const b = this.primary;
		this.emit({ type: "phase", text: FINISH_PHASES[this.finish], role: b });
		// Custom mode carries the task, since it says how to deliver.
		const prompt = this.finish === "custom" && task ? `${FINISH_PROMPTS.custom}\n\nOriginal task:\n${task}` : FINISH_PROMPTS[this.finish];
		this.beginTurn(b);
		try {
			this.endTurn(b, await this.withSteers(b).send(prompt, (e) => this.onAgentEvent(b, e)));
		} catch (e) {
			this.endTurn(b, { text: "", stopReason: "error" });
			this.emit({ type: "error", role: b, message: errorText(e) });
		}
	}

	/** Fire-and-forget: title the session after its first builder task, once. */
	private requestTitle(text: string) {
		const gen = this.o.generateTitle;
		if (!gen || this.titleRequested || !text.trim()) return;
		this.titleRequested = true;
		const seq = this.titleSeq;
		gen(text, this.o.cwd)
			.then((title) => {
				if (!title || seq !== this.titleSeq) return;
				this.title = title;
				this.emitState();
			})
			.catch(() => {});
	}

	/** Without a task: review+apply rounds on the work the builder has already done. */
	async startLoop(task?: string, rawImages?: unknown, rawFiles?: unknown): Promise<void> {
		// Without the loop feature a task is a plain message to the primary role.
		if (!this.features.loop) {
			if (!task?.trim() && rawImages === undefined && rawFiles === undefined) this.assertLoop();
			return this.chat(this.primary, task ?? "", rawImages, undefined, rawFiles);
		}
		const images = parseImages(rawImages);
		const pending = parseFiles(rawFiles, this.o.cwd);
		if (task && isResetCommand(task) && !images && !pending) return this.reset();
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const typed = task?.trim() ?? "";
		if (images) {
			await this.checkImages(this.primary, images);
			if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		}
		let files: FileRef[] | undefined;
		if (pending) {
			files = await saveFiles(pending, this.o.cwd);
			if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		}
		task = withFileNote(typed, files) || (images ? "See the attached image" + (images.length > 1 ? "s." : ".") : undefined);
		if (task) this.lastTask = task;
		if (task) this.emit({ type: "user", role: this.primary, text: typed, source: "chat", ...(images && { images }), ...(files && { files }) });
		this.requestTitle(typed);
		await this.runLoop({ task: task ?? this.lastTask, skipBuild: !task, images });
	}

	// --- plan mode ---

	/** Plan mode: send a message to the planner. The first one since the last hand-over is wrapped in planning
	 *  instructions; later ones continue the same planner conversation to refine the plan. */
	async planChat(text: string, rawImages?: unknown, rawFiles?: unknown): Promise<void> {
		this.assertPlan();
		return this.acceptChat(PLANNER, text, rawImages, rawFiles, (images, files) => {
			const request = withFileNote(text.trim(), files) || "See the attached image" + (images && images.length > 1 ? "s." : ".");
			const prompt = this.planRequests.length ? planFollowUpPrompt(request) : planPrompt(request);
			this.planRequests.push(request);
			return this.chatTurn(PLANNER, prompt, images);
		});
	}

	/** Hand the latest plan to the builder: as a loop task when loop is set, else as a plain chat message. */
	async buildPlan(loop: boolean): Promise<void> {
		this.assertPlan();
		loop &&= this.features.loop;
		const plan = this.plan;
		if (!plan) throw new Error("There is no finished plan to build.");
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const requests = this.planRequests;
		const prompt = buildPlanPrompt(plan.text, requests);
		this.clearPlan();
		this.emit({ type: "info", role: this.primary, text: `Plan handed to the ${this.config(this.primary).label.toLowerCase()}.` });
		if (!loop) return this.chatTurn(this.primary, prompt);
		const original = requests.join("\n\n") || undefined;
		if (original) this.lastTask = original;
		await this.runLoop({ task: prompt, finishTask: original });
	}

	/** Forget the plan and start the next plan-mode message with fresh planning instructions. */
	private clearPlan() {
		this.plan = undefined;
		this.planRequests = [];
	}

	/** Continue the last stopped loop: re-run the interrupted step (with a note saying so), then the remaining ones. */
	async continueLoop(): Promise<void> {
		this.assertLoop();
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const it = this.interrupted;
		if (!it) throw new Error("There is no stopped loop to continue.");
		this.emit({ type: "info", role: this.primary, text: "Continuing the stopped loop." });
		await this.runLoop({ task: it.task, finishTask: it.finishTask, resume: it.resume });
	}

	/** finishTask: what the custom finish repeats as the original task, when it isn't the loop's task (a handed-over plan). */
	private async runLoop(o: { task?: string; finishTask?: string; skipBuild?: boolean; images?: ImageAttachment[]; resume?: LoopResume }): Promise<void> {
		this.assertLoop();
		// The loop module names its roles builder and simplifier; the builder is the primary role here.
		const pane = (r: Role) => (r === "builder" ? this.primary : r);
		const ctl = (this.loopCtl = new AbortController());
		this.interrupted = undefined;
		this.emitState();
		try {
			const summary = await runLoop({
				task: o.task,
				skipBuild: o.skipBuild,
				resume: o.resume,
				builderMessage: this.lastBuilderText,
				rounds: () => this.rounds,
				builder: this.withSteers(this.primary, o.images),
				simplifier: this.withSteers(SIMPLIFIER),
				signal: ctl.signal,
				handedOver: () => this.handingOver,
				onEvent: (role, e) => this.onAgentEvent(pane(role), e),
				onPhase: (text, role) => this.emit({ type: "phase", text, ...(role && { role: pane(role) }) }),
				onTurnStart: (role) => this.beginTurn(pane(role)),
				onTurnEnd: (role, result) => this.endTurn(pane(role), result),
			});
			const { resume, ...rest } = summary;
			if (resume) this.interrupted = { task: o.task, finishTask: o.finishTask, resume };
			if (rest.stopped === "no-suggestions" || rest.stopped === "max-rounds") {
				await this.finishTurn(ctl.signal, o.finishTask ?? o.task);
			}
			this.emit({ type: "loop-end", ...rest });
		} catch (e) {
			for (const role of this.panes) this.endTurn(role, { text: "", stopReason: "error" });
			this.emit({ type: "error", message: errorText(e) });
			this.emit({ type: "loop-end", rounds: 0, stopped: "error" });
		} finally {
			this.loopCtl = undefined;
			this.emitState();
		}
		this.flushQuestions();
		await Promise.all(this.panes.map((role) => this.flushAfter(role, ctl.signal.aborted)));
	}

	/** Stop the loop's simplifier at once and hand what it wrote so far to the builder; the loop carries on. */
	async handOver(): Promise<void> {
		this.assertLoop();
		if (!this.loopCtl || this.running[SIMPLIFIER] === undefined) throw new Error("The simplifier isn't reviewing in a loop right now.");
		this.handingOver = true;
		const interrupt = this.backends[SIMPLIFIER]!.interrupt();
		for (const [id, p] of this.permissions) if (p.role === SIMPLIFIER) this.answerPermission(id, false);
		for (const [id, q] of this.questions) if (q.role === SIMPLIFIER) this.answerQuestion(id, undefined);
		await interrupt;
	}

	/** Interrupt whatever runs, abort the loop, deny pending permission requests. */
	async stop(): Promise<void> {
		for (const role of this.panes) this.sendNowPending[role] = false;
		// Interrupt first so a backend waiting on a permission answer sees the turn is cancelled, not just denied.
		this.loopCtl?.abort();
		const interrupts = this.panes.filter((r) => this.running[r] !== undefined).map((r) => this.active(r).interrupt());
		for (const id of this.permissions.keys()) this.answerPermission(id, false);
		for (const id of this.questions.keys()) this.answerQuestion(id, undefined);
		await Promise.all(interrupts);
	}

	// --- permissions ---

	private askPermission(role: Role, req: PermissionRequest): Promise<boolean> {
		const id = `p${++this.permSeq}`;
		return new Promise((resolve) => {
			this.permissions.set(id, { role, resolve });
			this.emit({ type: "permission", id, role, ...req });
		});
	}

	answerPermission(id: string, allow: boolean) {
		const p = this.permissions.get(id);
		if (!p) throw new Error("That permission request is no longer pending.");
		this.permissions.delete(id);
		this.emit({ type: "permission-resolved", id, allow });
		p.resolve(allow);
	}

	// --- questions ---

	private askQuestion(role: Role, questions: Question[]): Promise<QuestionAnswer[] | undefined> {
		const id = `q${++this.questionSeq}`;
		return new Promise((resolve) => {
			this.questions.set(id, { role, questions, resolve });
			this.emit({ type: "question", id, role, questions });
		});
	}

	/** Answer a pending question request: one answer per question, or undefined to dismiss it. */
	answerQuestion(id: string, answers: QuestionAnswer[] | undefined) {
		const q = this.questions.get(id);
		if (!q) throw new Error("That question is no longer pending.");
		const count = q.questions.length;
		if (answers && answers.length !== count) throw new Error(`Expected ${count} answer${count === 1 ? "" : "s"}.`);
		this.questions.delete(id);
		this.emit({ type: "question-resolved", id, answers });
		if (answers) this.emit({ type: "user", role: q.role, text: formatAnswers(q.questions, answers), source: "question", id });
		q.resolve(answers);
	}

	// --- settings ---

	async setModel(role: AgentRole, spec: string): Promise<void> {
		const cfg = this.config(role);
		this.assertIdle(role, role === SIMPLIFIER);
		const { kind, model } = this.o.parseSpec(spec.trim());
		const old = this.backends[role]!;
		let text: string;
		if (kind === old.kind) {
			await old.setModel(model);
			text = `${role === this.paneOf(role) ? "Model" : `${cfg.label} model`} set to ${kind}:${model}.`;
		} else {
			const effort = kind !== "claude" || role === SIMPLIFIER ? undefined : cfg.effort ?? defaultEffort(role);
			this.backends[role] = this.make(role, kind, model, effort, false);
			if (role === PLANNER) this.clearPlan();
			else this.interrupted = undefined;
			if (role === this.primary) this.lastBuilderText = undefined;
			await old.close().catch(() => {});
			text = `Switched to ${kind}:${model}. This is a new backend, so the conversation was lost.`;
		}
		this.emit({ type: "info", role: this.paneOf(role), text, setting: `model:${role}` });
		this.usage[role] = undefined;
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(role);
	}

	async setEffort(role: AgentRole, effort: Effort): Promise<void> {
		if (!EFFORTS.includes(effort)) throw new Error(`Unknown effort "${effort}".`);
		const cfg = this.config(role);
		this.assertIdle(role, role === SIMPLIFIER);
		await this.backends[role]!.setEffort(effort);
		this.emit({ type: "info", role: this.paneOf(role), text: `${role === this.paneOf(role) ? "Effort" : `${cfg.label} effort`} set to ${effort}.`, setting: `effort:${role}` });
		this.emitState();
	}

	setFinish(finish: Finish) {
		this.assertLoop();
		if (!FINISHES.includes(finish)) throw new Error(`Finish must be one of ${FINISHES.join(", ")}.`);
		this.finish = finish;
		this.emitState();
	}

	setRounds(n: number) {
		this.assertLoop();
		if (!isValidRounds(n)) throw new Error("Rounds must be a whole number from 0 to 20.");
		this.rounds = n;
		this.emitState();
	}

	async reset(): Promise<void> {
		for (const r of this.panes) this.assertIdle(r);
		this.interrupted = undefined;
		for (const r of this.panes) {
			await this.btwClose(r);
			await this.backends[r]!.reset();
			this.steerQueue[r] = [];
			this.afterQueue[r] = [];
			delete this.peersSeen[r];
			if (r === this.primary) {
				for (const a of this.agentIds.filter((x) => this.paneOf(x) !== x)) {
					await this.backends[a]!.reset();
					delete this.peersSeen[a];
				}
				this.clearPlan();
				this.planning = false;
				this.lastBuilderText = undefined;
				this.title = undefined;
				this.titleRequested = false;
				this.titleSeq++;
			}
			this.log = this.log.filter((e) => !("role" in e) || e.role !== r);
			this.detailed = this.detailed.filter((e) => this.log.includes(e));
			this.emit({ type: "cleared", role: r });
			this.emit({ type: "info", role: r, text: "Started a fresh conversation." });
		}
		this.emitState();
	}

	/** Models for each backend kind, cached per kind. A kind whose listing fails is left out. */
	async listModels(): Promise<Partial<Record<BackendKind, ModelInfo[]>>> {
		// Kinds no role runs yet are probed too, so any role (the builder included) can switch to them.
		// Kinds a role runs are always listed; other kinds only when the app supports them (SessionOptions.kinds).
		const kinds = new Set<BackendKind>([...this.agentIds.map((r) => this.backends[r]!.kind), ...(this.o.kinds ?? (["claude", "agy"] as const))]);
		for (const kind of kinds) {
			if (this.modelCache[kind]) continue;
			const role = this.agentIds.find((r) => this.backends[r]!.kind === kind);
			let probe: Backend | undefined;
			try {
				// A factory that refuses the kind (throws) just leaves it out, like a failed listing.
				if (!role) probe = this.o.create(kind, { role: this.primary, model: PROBE_MODELS[kind], side: true });
				this.modelCache[kind] = await (role ? this.backends[role]! : probe!).listModels();
			} catch (e) {
				// A probed kind that fails (not installed or not signed in) is simply not offered.
				if (role) this.emit({ type: "error", role: this.paneOf(role), message: `Could not list ${kind} models: ${errorText(e)}` });
			} finally {
				await probe?.close().catch(() => {});
			}
		}
		return { ...this.modelCache };
	}

	// --- side chat (/btw) ---

	/**
	 * Asks a side question in the role's side chat, opening it first if needed. It runs on its own read-only
	 * backend with the role's current kind, model and effort (Claude: a fork of the main conversation), so it works
	 * while the main agent is busy and never touches its conversation, transcript or turn state. Permission
	 * prompts are denied outright so nothing can block on the user.
	 */
	async btw(role: Role, text: string): Promise<void> {
		this.assertPane(role);
		if (!text.trim()) throw new Error("Type a question after /btw.");
		let chat = this.btws[role];
		if (chat?.busy) throw new Error("The side chat is still answering.");
		if (!chat) {
			const main = this.backends[role]!;
			const { kind } = main;
			const resumeSessionId = kind === "claude" ? main.currentSessionId?.() : undefined;
			const backend = this.o.create(kind, {
				role,
				model: main.getModel(),
				effort: kind === "claude" ? main.getEffort() : undefined,
				side: true,
				resumeSessionId,
				forkSession: !!resumeSessionId,
				askPermission: async () => false,
			});
			chat = { backend, busy: false };
			this.btws[role] = chat;
		}
		const current = chat;
		const live = () => this.btws[role] === current;
		current.busy = true;
		this.emitBtw({ type: "btw", kind: "user", role, text });
		try {
			const r = await current.backend.send(text, (event) => live() && this.emitBtw({ type: "btw", kind: "agent", role, event }));
			if (live()) this.emitBtw({ type: "btw", kind: "end", role, stopReason: r.stopReason });
		} catch (e) {
			if (live()) this.emitBtw({ type: "btw", kind: "end", role, stopReason: "error", error: errorText(e) });
		} finally {
			current.busy = false;
		}
	}

	/** Closes the role's side chat, if open, and disposes of its backend. */
	async btwClose(role: Role): Promise<void> {
		this.assertPane(role);
		const chat = this.btws[role];
		if (!chat) return;
		delete this.btws[role];
		this.emitBtw({ type: "btw", kind: "closed", role });
		await chat.backend.interrupt().catch(() => {});
		await chat.backend.close().catch(() => {});
	}

	async close(): Promise<void> {
		await Promise.all(this.panes.map((r) => this.btwClose(r)));
		this.stopUsagePolling();
		await this.stop().catch(() => {});
		await Promise.all(this.agentIds.map((r) => this.backends[r]!.close().catch(() => {})));
	}
}

/** Answers as chat text, one line per question: "**header**: labels", with the typed text in place of OTHER_OPTION. */
export function formatAnswers(questions: Question[], answers: QuestionAnswer[]): string {
	return questions
		.map((q, i) => {
			const a = answers[i];
			const picked = (a?.selected ?? []).map((l) => (l === OTHER_OPTION && a?.other?.trim() ? a.other.trim() : l));
			return `**${q.header || q.question}**: ${picked.join(", ") || "(no answer)"}`;
		})
		.join("\n");
}

/** The role list from SessionOptions: roles as given, else builder, simplifier and planner from their fields. */
function roleOptions(o: SessionOptions): RoleOption[] {
	if (o.roles) return o.roles;
	if (!o.builder) throw new Error("SessionOptions needs roles or a builder.");
	const list: RoleOption[] = [{ id: "builder", ...o.builder }];
	if (o.simplifier) list.push({ id: SIMPLIFIER, ...o.simplifier });
	if (o.features?.plan !== false) list.push({ id: PLANNER, ...(o.planner ?? { spec: `${DEFAULTS.planner.kind}:${DEFAULTS.planner.model}`, effort: DEFAULTS.planner.effort }) });
	return list;
}

/** The Claude effort a role gets when switched to Claude without one configured. */
const defaultEffort = (role: AgentRole): Effort | undefined => (role === PLANNER ? DEFAULTS.planner.effort : DEFAULTS.builder.effort);

/** A steer's subagent target from a client message, or undefined when absent or malformed. */
export function parseSteerTarget(raw: unknown): SteerTarget | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { id, agentId, name } = raw as Record<string, unknown>;
	if (typeof id !== "string" || !id || typeof name !== "string") return undefined;
	return { id, name, ...(typeof agentId === "string" && agentId && { agentId }) };
}

/** The text handed to the main agent for a steer meant for one of its subagents: a request to forward it. */
export function forwardNote(to: SteerTarget, text: string): string {
	const body = text || "(images only)";
	if (to.agentId)
		return `[The user sent this message to your subagent ${to.name} (agentId ${to.agentId}). Forward it to them with SendMessage, verbatim, unless it is clearly meant for you.]\n\n${body}`;
	return `[The user sent this message to your subagent ${to.name}, which has no agentId yet (it may still be running in the foreground). Pass it on to them verbatim (e.g. with SendMessage) as soon as you can, unless it is clearly meant for you.]\n\n${body}`;
}

/** The note before a message sent with "Stop & message", so the main agent knows which subagent was stopped. */
export function stoppedNote(description: string, text: string): string {
	return `[The user stopped your subagent "${description}" and sent this message about it. It did not finish; act on the message (for example, run it again with new instructions).]\n\n${text}`;
}
