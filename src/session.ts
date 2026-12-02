// UI-free session state: the two agents, the loop, permissions, and an event stream with history.

import { runLoop, type LoopResume } from "./loop.ts";
import { parseImages } from "./images.ts";
import type { Usage } from "./usage.ts";
import { AGENT_ROLES, type AgentEvent, type AgentRole, type Backend, type BackendKind, type BackendOptions, DEFAULTS, type Effort, EFFORTS, FINISHES, type Finish, type ImageAttachment, type ModelInfo, OTHER_OPTION, type Question, type QuestionAnswer, type Role, ROLES, type TurnResult, defaultFallbacks, imageMimeType, inputPath, isReadTool } from "./types.ts";

export { EFFORTS, ROLES };

/** /new and its alias /clear reset both agents. */
const isResetCommand = (text: string) => ["/new", "/clear"].includes(text.trim());

/** Absolute, normalised path (`..` and `.` collapsed) of `path` relative to `cwd`. Kept free of node:path: the web build type-checks this file. */
const resolvePath = (cwd: string, path: string) => decodeURIComponent(new URL(path.replace(/[%#?]/g, encodeURIComponent), `file://${cwd.replace(/[%#?]/g, encodeURIComponent).replace(/\/?$/, "/")}`).pathname);

export type BackendFactory = (
	kind: BackendKind,
	opts: Pick<BackendOptions, "role" | "model" | "effort" | "askPermission" | "askQuestion"> & Partial<Pick<BackendOptions, "resumeSessionId" | "forkSession" | "fallbackModels">> & {
		/** A throwaway side-chat backend (see Session.btw): read-only, never resumes or records the role's saved session. */
		side?: boolean;
	},
) => Backend;

/** Side-chat (/btw) events. Sent to clients live only: never logged, replayed, persisted or counted as busy.
 *  user: a question was asked and its answer started; end: the answer finished (error: why it failed). */
export type BtwEvent =
	| { type: "btw"; kind: "user"; role: Role; text: string }
	| { type: "btw"; kind: "agent"; role: Role; event: AgentEvent }
	| { type: "btw"; kind: "end"; role: Role; stopReason: string; error?: string }
	| { type: "btw"; kind: "closed"; role: Role };

export interface RoleState {
	kind: BackendKind;
	model: string;
	/** `kind:model`, the form setModel accepts. */
	spec: string;
	effort?: Effort;
	/** Claude always; agy when its model id has an effort suffix (e.g. gemini-4-neon-high). */
	effortSupported: boolean;
	/** Id of the running turn, if any. */
	turn?: number;
	/** Plan usage limits of the role's backend, when known (see startUsagePolling). */
	usage?: Usage;
}

/** The planner (plan mode): its turns run in the builder pane, so they count as the builder's turns. */
export interface PlannerState extends Omit<RoleState, "turn"> {
	/** A planner turn is running (it is roles.builder.turn). */
	busy: boolean;
	/** Turn id of the latest finished plan that can be handed to the builder (buildPlan). */
	planTurn?: number;
}

export interface SessionState {
	cwd: string;
	yolo: boolean;
	rounds: number;
	finish: Finish;
	busy: boolean;
	loop: boolean;
	/** A stopped loop can be continued from the step it was interrupted at (continueLoop). */
	canContinueLoop: boolean;
	/** The loop's simplifier is reviewing and can be stopped with its review handed over (handOver). */
	canHandOver: boolean;
	lastTask?: string;
	/** Short task title generated from the first builder message. */
	title?: string;
	roles: Record<Role, RoleState>;
	planner: PlannerState;
}

/** Everything the page renders. JSON-serialisable. */
export type SessionEvent =
	| { type: "state"; state: SessionState }
	| { type: "user"; role: Role; text: string; source: "chat"; images?: ImageAttachment[] }
	/** A message sent while the role was working. queued: the backend could not take it mid-turn, so it waits
	 *  for the role's next prompt (see steer-delivered). turn: the role's running turn when it was sent, so the page
	 *  places it among that turn's output at this point rather than after the whole turn. */
	| { type: "user"; role: Role; text: string; source: "steer"; id: string; queued: boolean; turn?: number; images?: ImageAttachment[] }
	/** The user's answers to question request id, as a chat line per question; follows its question-resolved. */
	| { type: "user"; role: Role; text: string; source: "question"; id: string }
	/** Queued steers handed to the backend; turn is the turn that carries them (they move there in the transcript). */
	| { type: "steer-delivered"; role: Role; ids: string[]; turn?: number }
	/** A queued steer the user withdrew before it was delivered. */
	| { type: "steer-cancelled"; role: Role; id: string }
	/** agent/model: set when the planner runs this builder-pane turn (plan mode). */
	| { type: "turn-start"; role: Role; turn: number; agent?: "planner"; model?: string }
	| { type: "agent"; role: Role; turn: number; event: AgentEvent }
	| { type: "turn-end"; role: Role; turn: number; stopReason: string; costUsd?: number }
	| { type: "phase"; text: string }
	| { type: "loop-end"; rounds: number; stopped: string; costUsd?: number }
	| { type: "permission"; id: string; role: Role; tool: string; summary: string }
	| { type: "permission-resolved"; id: string; allow: boolean }
	| { type: "question"; id: string; role: Role; questions: Question[] }
	/** answers is undefined when the user dismissed the questions (or they were cancelled). */
	| { type: "question-resolved"; id: string; answers?: QuestionAnswer[] }
	| { type: "cleared"; role: Role }
	| { type: "info"; role?: Role; text: string }
	| { type: "error"; role?: Role; message: string };

/** The builder's last turn of a finished loop, by finish mode. */
export const FINISH_PROMPTS: Record<Finish, string> = {
	commit:
		"The loop is finished. If this is a git repository with uncommitted changes, stage all changes and commit them " +
		"with a concise message: an imperative summary line of at most 72 characters, optionally followed by a blank line " +
		"and a short body. Follow any commit conventions of the repository or user. If the tree is clean or this isn't " +
		"a git repository, do nothing. Reply with one line saying what you did.",
	multi:
		"The loop is finished. If this is a git repository with uncommitted changes, commit them as a series of " +
		"independent, atomic commits, each with one clearly separated concern: group related changes, stage them per " +
		"commit (e.g. `git add -p` or by path), and give each its own concise message (imperative summary of at most 72 " +
		"characters, optional body). Every commit should make sense on its own. Follow any commit conventions of the " +
		"repository or user. If the tree is clean or this isn't a git repository, do nothing. Reply with one line per " +
		"commit you made.",
	pr:
		"The loop is finished. Open a pull request with the changes: if you are on the default branch, create a feature " +
		"branch first. Stage and commit all changes with a concise message (imperative summary of at most 72 characters, " +
		"optional body; follow any commit conventions of the repository or user), push the branch with -u, and open the " +
		"pull request with `gh pr create` and a clear title and body. Reply with the pull request URL. If a step fails, " +
		"stop and say which step failed and why.",
	custom:
		"The loop is finished. Deliver the changes the way the user's original task (repeated below) asks for, for " +
		"example a commit, a pull request, or leaving them uncommitted. Follow any commit conventions of the repository " +
		"or user. If the task doesn't say how to deliver the changes, do nothing. Reply with one line saying what you " +
		"did (with the pull request URL if you opened one). If a step fails, stop and say which step failed and why.",
};

const FINISH_PHASES: Record<Finish, string> = { commit: "Committing", multi: "Committing", pr: "Opening the pull request", custom: "Delivering the changes" };

export interface SessionOptions {
	create: BackendFactory;
	parseSpec: (spec: string) => { kind: BackendKind; model: string };
	cwd: string;
	builder: { spec: string; effort?: Effort };
	simplifier: { spec: string; effort?: Effort };
	/** Default: DEFAULTS.planner. explicit: the user chose this model, so it gets no fallback chain. */
	planner?: { spec: string; effort?: Effort; explicit?: boolean };
	rounds: number;
	finish?: Finish;
	yolo?: boolean;
	historyLimit?: number;
	/** Writes a short title for the task (see title.ts). Without it the session has no generated title. */
	generateTitle?: (text: string, cwd: string) => Promise<string | undefined>;
	/** Transcript of a resumed session: becomes history() so the page shows it as before the restart. */
	restore?: { events: SessionEvent[]; title?: string; lastTask?: string };
	/** Status of other sessions working in the same directory, or undefined when there are none. Prepended to an
	 *  agent's next prompt whenever it differs from what that agent last saw. */
	peers?: () => string | undefined;
}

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
	/** The builder pane's current (or, when idle, last) turn is the planner's. */
	private planning = false;
	/** What the user wrote to the planner since the last hand-over: the first is the original request. */
	private planRequests: string[] = [];
	/** The latest finished plan, until it is handed over or the conversation resets. */
	private plan?: { text: string; turn: number };
	private running: Record<Role, number | undefined> = { builder: undefined, simplifier: undefined };
	private lastTurn: Record<Role, number> = { builder: 0, simplifier: 0 };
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
	private steerQueue: Record<Role, { id: string; text: string; images?: ImageAttachment[] }[]> = { builder: [], simplifier: [] };
	private steerSeq = 0;
	/** Set by sendNow: the interrupted chat turn is followed by one carrying the queued steers. */
	private sendNowPending: Record<Role, boolean> = { builder: false, simplifier: false };
	/** Where the last loop was stopped, for continueLoop. Cleared when the conversation it belongs to changes. */
	private interrupted?: { task?: string; finishTask?: string; resume: LoopResume };
	private historyLimit: number;
	/** Absolute paths of image files an agent read this session: the only files the server serves as previews. */
	private readImages = new Set<string>();
	private usage: Partial<Record<AgentRole, Usage>> = {};
	private usageTimer?: ReturnType<typeof setInterval>;
	private usageSeq: Record<AgentRole, number> = { builder: 0, simplifier: 0, planner: 0 };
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
		this.rounds = o.rounds;
		this.finish = o.finish ?? DEFAULTS.finish;
		this.historyLimit = o.historyLimit ?? 5000;
		for (const role of AGENT_ROLES) {
			const cfg = this.config(role);
			const { kind, model } = o.parseSpec(cfg.spec);
			this.backends[role] = this.make(role, kind, model, cfg.effort, !cfg.explicit);
		}
		if (o.restore) this.restore(o.restore);
	}

	private config(role: AgentRole): { spec: string; effort?: Effort; explicit?: boolean } {
		if (role !== "planner") return this.o[role];
		return this.o.planner ?? { spec: `${DEFAULTS.planner.kind}:${DEFAULTS.planner.model}`, effort: DEFAULTS.planner.effort };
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
		for (const e of r.events) {
			if (e.type === "state") continue;
			this.log.push(e);
			if (e.type === "turn-start") {
				open.set(e.turn, e.role);
				this.turnSeq = Math.max(this.turnSeq, e.turn);
				this.lastTurn[e.role] = e.turn;
			} else if (e.type === "turn-end") open.delete(e.turn);
			else if (e.type === "permission") {
				pending.set(e.id, "permission");
				this.permSeq = Math.max(this.permSeq, seq(e.id));
			} else if (e.type === "question") {
				pending.set(e.id, "question");
				this.questionSeq = Math.max(this.questionSeq, seq(e.id));
			} else if (e.type === "permission-resolved" || e.type === "question-resolved") pending.delete(e.id);
			else if (e.type === "user" && e.source === "steer") this.steerSeq = Math.max(this.steerSeq, seq(e.id));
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
		const roles = {} as Record<Role, RoleState>;
		for (const role of ROLES) roles[role] = { ...info(role), turn: this.running[role] };
		const planner: PlannerState = { ...info("planner"), busy: this.planning && this.running.builder !== undefined, planTurn: this.plan?.turn };
		return {
			cwd: this.o.cwd,
			yolo: !!this.o.yolo,
			rounds: this.rounds,
			finish: this.finish,
			busy: this.busy,
			loop: !!this.loopCtl,
			canContinueLoop: !this.loopCtl && !!this.interrupted,
			canHandOver: !!this.loopCtl && this.running.simplifier !== undefined,
			lastTask: this.lastTask,
			title: this.title,
			roles,
			planner,
		};
	}

	private emitState() {
		this.emit({ type: "state", state: this.snapshot() });
	}

	get busy(): boolean {
		return !!this.loopCtl || ROLES.some((r) => this.running[r] !== undefined);
	}

	// --- turns ---

	/** fallbacks: false for an explicitly chosen model, which gets no fallback chain. */
	private make(role: AgentRole, kind: BackendKind, model: string, effort?: Effort, fallbacks = true): Backend {
		const fallbackModels = fallbacks ? defaultFallbacks(role, kind, model) : undefined;
		return this.o.create(kind, {
			role,
			model,
			...(fallbackModels && { fallbackModels }),
			effort: kind === "claude" ? effort : undefined,
			askPermission: (req) => this.askPermission(paneOf(role), req.tool, req.summary),
			askQuestion: (questions) => this.askQuestion(paneOf(role), questions),
		});
	}

	/** agent: planner runs the turn in the builder pane (plan mode). */
	private beginTurn(agent: AgentRole): number {
		const role = paneOf(agent);
		const planner = agent === "planner";
		if (role === "simplifier") this.handingOver = false;
		if (role === "builder") this.planning = planner;
		const turn = ++this.turnSeq;
		this.running[role] = turn;
		this.lastTurn[role] = turn;
		this.emit({ type: "turn-start", role, turn, ...(planner && { agent: "planner" as const, model: `${this.backends.planner.kind}:${this.backends.planner.getModel()}` }) });
		this.emitState();
		return turn;
	}

	private endTurn(role: Role, result: TurnResult) {
		const turn = this.running[role];
		if (turn === undefined) return;
		this.running[role] = undefined;
		if (role === "builder" && this.planning) {
			if (result.text.trim() && result.stopReason !== "cancelled" && result.stopReason !== "error") this.plan = { text: result.text, turn };
		} else if (role === "builder" && result.text.trim()) this.lastBuilderText = result.text;
		this.emit({ type: "turn-end", role, turn, stopReason: result.stopReason, costUsd: result.costUsd });
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(role === "builder" && this.planning ? "planner" : role);
	}

	/** The backend running (or that last ran) the role's pane turns: the planner's after a plan-mode turn. */
	private active(role: Role): Backend {
		return role === "builder" && this.planning ? this.backends.planner : this.backends[role];
	}

	// --- usage ---

	/** Poll each backend's plan usage now and every intervalMs; also refreshed after each turn and model change. */
	startUsagePolling(intervalMs = 60_000) {
		if (this.usageTimer) return;
		this.usageTimer = setInterval(() => AGENT_ROLES.forEach((r) => void this.refreshUsage(r)), intervalMs);
		(this.usageTimer as { unref?: () => void }).unref?.();
		AGENT_ROLES.forEach((r) => void this.refreshUsage(r));
	}

	stopUsagePolling() {
		clearInterval(this.usageTimer);
		this.usageTimer = undefined;
	}

	/** Failures leave the last reading in place. A reading for a backend or model replaced meanwhile is dropped. */
	async refreshUsage(role: AgentRole): Promise<void> {
		const b = this.backends[role];
		if (!b.usage) return;
		const seq = ++this.usageSeq[role];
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
	}

	private assertIdle(agent: AgentRole) {
		const role = paneOf(agent);
		if (this.loopCtl) throw new Error("A loop is running. Stop it or wait for it to finish.");
		if (this.running[role] !== undefined) throw new Error(`The ${role} is busy.`);
	}

	/** Throws a readable error when the role's model cannot take images. */
	private async checkImages(role: AgentRole, images: ImageAttachment[] | undefined) {
		const b = this.backends[role];
		if (images?.length && b.supportsImages && !(await b.supportsImages())) {
			throw new Error(`The ${role}'s model (${b.kind}:${b.getModel()}) does not accept images. Remove them or switch models.`);
		}
	}

	async chat(role: Role, text: string, rawImages?: unknown): Promise<void> {
		return this.acceptChat(role, text, rawImages, (images) => this.chatTurn(role, text, images));
	}

	/** The shared start of chat and planChat: validates the message (a reset command just resets), checks its
	 *  images against the agent's model, shows it, requests a title, then runs the turn. Without images nothing
	 *  is awaited before run, so the turn starts synchronously. */
	private async acceptChat(agent: AgentRole, text: string, rawImages: unknown, run: (images?: ImageAttachment[]) => Promise<void>): Promise<void> {
		const images = parseImages(rawImages);
		if (!text.trim() && !images) throw new Error("Empty message.");
		if (isResetCommand(text) && !images) return this.reset();
		this.assertIdle(agent);
		if (images) {
			await this.checkImages(agent, images);
			this.assertIdle(agent);
		}
		const role = paneOf(agent);
		this.emit({ type: "user", role, text, source: "chat", ...(images && { images }) });
		if (role === "builder") this.requestTitle(text);
		await run(images);
	}

	/** agent: planner runs the turn in the builder pane (plan mode). */
	private async chatTurn(agent: AgentRole, text: string, images?: ImageAttachment[]): Promise<void> {
		this.beginTurn(agent);
		const role = paneOf(agent);
		let stopReason = "error";
		try {
			const p = this.withNotes(role, text, images, agent);
			const result = await this.backends[agent].send(p.prompt, (e) => this.onAgentEvent(role, e), p.images);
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
		if ((stopReason !== "cancelled" || now) && !this.loopCtl && this.running[role] === undefined && this.steerQueue[role].length) {
			await this.chatTurn(agent, "");
		}
	}

	get cwd(): string {
		return this.o.cwd;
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
		const notes = this.steerQueue[role].splice(0);
		if (notes.length) {
			this.emit({ type: "steer-delivered", role, ids: notes.map((n) => n.id), ...this.turnOf(role) });
			const head = notes
				.map((n) => `Note from the user, sent while you were working:\n${n.text || "(images only)"}${n.images ? ` [${n.images.length} image${n.images.length === 1 ? "" : "s"} attached]` : ""}`)
				.join("\n\n");
			const all = [...notes.flatMap((n) => n.images ?? []), ...(images ?? [])];
			prompt = prompt ? `${head}\n\n${prompt}` : head;
			images = all.length ? all : undefined;
		}
		return { prompt: this.withPeers(agent, prompt), images };
	}

	/** Send a message to a role whose turn is running: injected if the backend can, else queued for its next prompt. */
	async steer(role: Role, text: string, rawImages?: unknown): Promise<void> {
		const images = parseImages(rawImages);
		text = text.trim();
		if (!text && !images) throw new Error("Empty message.");
		if (this.running[role] === undefined) throw new Error(`The ${role} is not working; send a normal message.`);
		const agent: AgentRole = role === "builder" && this.planning ? "planner" : role;
		if (images) await this.checkImages(agent, images);
		const id = `s${++this.steerSeq}`;
		const b = this.active(role);
		const extra = images && { images };
		if (b.steer && (await b.steer(text, images).catch(() => false))) {
			this.emit({ type: "user", role, text, source: "steer", id, queued: false, ...this.turnOf(role), ...extra });
			return;
		}
		this.steerQueue[role].push({ id, text, ...extra });
		this.emit({ type: "user", role, text, source: "steer", id, queued: true, ...this.turnOf(role), ...extra });
		// The turn may have ended while we waited on the backend: start the follow-up now.
		if (!this.loopCtl && this.running[role] === undefined) await this.chatTurn(agent, "");
	}

	/** { turn } for the role's running turn, or nothing when it is idle. */
	private turnOf(role: Role): { turn?: number } {
		const turn = this.running[role];
		return turn === undefined ? {} : { turn };
	}

	/** Withdraw a queued steer that has not been delivered yet. Steers the backend took mid-turn are already
	 *  in the agent's input and can't be withdrawn. */
	cancelSteer(role: Role, id: string): void {
		const queue = this.steerQueue[role];
		const i = queue.findIndex((n) => n.id === id);
		if (i < 0) throw new Error("That message was already sent.");
		queue.splice(i, 1);
		this.emit({ type: "steer-cancelled", role, id });
	}

	/** Deliver the role's queued steers now: interrupt its running chat turn and start one with them. */
	async sendNow(role: Role): Promise<void> {
		if (this.loopCtl) throw new Error("A loop is running; queued messages go with the role's next loop prompt.");
		if (!this.steerQueue[role].length) throw new Error("Nothing is waiting to be sent.");
		if (this.running[role] === undefined) return this.chatTurn(role === "builder" && this.planning ? "planner" : role, "");
		this.sendNowPending[role] = true;
		await this.active(role).interrupt();
	}

	/** The role's backend, with queued steers prepended to each prompt (for the loop). images go with the first prompt. */
	private withSteers(role: Role, images?: ImageAttachment[]): Pick<Backend, "send" | "interrupt"> {
		const b = this.backends[role];
		return {
			send: (prompt: string, onEvent: (e: AgentEvent) => void) => {
				const p = this.withNotes(role, prompt, images);
				images = undefined;
				return b.send(p.prompt, onEvent, p.images);
			},
			interrupt: () => b.interrupt(),
		};
	}

	/** One more builder turn that commits, opens a pull request, or does what the task asked, per the finish setting. */
	private async finishTurn(signal: AbortSignal, task?: string): Promise<void> {
		if (signal.aborted) return;
		this.emit({ type: "phase", text: FINISH_PHASES[this.finish] });
		// Custom mode carries the task, since it says how to deliver.
		const prompt = this.finish === "custom" && task ? `${FINISH_PROMPTS.custom}\n\nOriginal task:\n${task}` : FINISH_PROMPTS[this.finish];
		this.beginTurn("builder");
		try {
			this.endTurn("builder", await this.backends.builder.send(this.withPeers("builder", prompt), (e) => this.onAgentEvent("builder", e)));
		} catch (e) {
			this.endTurn("builder", { text: "", stopReason: "error" });
			this.emit({ type: "error", role: "builder", message: errorText(e) });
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
	async startLoop(task?: string, rawImages?: unknown): Promise<void> {
		const images = parseImages(rawImages);
		if (task && isResetCommand(task) && !images) return this.reset();
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const typed = task?.trim() ?? "";
		task = typed || (images ? "See the attached image" + (images.length > 1 ? "s." : ".") : undefined);
		if (images) {
			await this.checkImages("builder", images);
			if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		}
		if (task) this.lastTask = task;
		if (task) this.emit({ type: "user", role: "builder", text: typed, source: "chat", ...(images && { images }) });
		this.requestTitle(typed);
		await this.runLoop({ task: task ?? this.lastTask, skipBuild: !task, images });
	}

	// --- plan mode ---

	/** Plan mode: send a message to the planner. The first one since the last hand-over is wrapped in planning
	 *  instructions; later ones continue the same planner conversation to refine the plan. */
	async planChat(text: string, rawImages?: unknown): Promise<void> {
		return this.acceptChat("planner", text, rawImages, (images) => {
			const request = text.trim() || "See the attached image" + (images && images.length > 1 ? "s." : ".");
			const prompt = this.planRequests.length ? planFollowUpPrompt(request) : planPrompt(request);
			this.planRequests.push(request);
			return this.chatTurn("planner", prompt, images);
		});
	}

	/** Hand the latest plan to the builder: as a loop task when loop is set, else as a plain chat message. */
	async buildPlan(loop: boolean): Promise<void> {
		const plan = this.plan;
		if (!plan) throw new Error("There is no finished plan to build.");
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const requests = this.planRequests;
		const prompt = buildPlanPrompt(plan.text, requests);
		this.clearPlan();
		this.emit({ type: "info", role: "builder", text: "Plan handed to the builder." });
		if (!loop) return this.chatTurn("builder", prompt);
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
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		const it = this.interrupted;
		if (!it) throw new Error("There is no stopped loop to continue.");
		this.emit({ type: "info", role: "builder", text: "Continuing the stopped loop." });
		await this.runLoop({ task: it.task, finishTask: it.finishTask, resume: it.resume });
	}

	/** finishTask: what the custom finish repeats as the original task, when it isn't the loop's task (a handed-over plan). */
	private async runLoop(o: { task?: string; finishTask?: string; skipBuild?: boolean; images?: ImageAttachment[]; resume?: LoopResume }): Promise<void> {
		const ctl = (this.loopCtl = new AbortController());
		this.interrupted = undefined;
		this.emitState();
		try {
			const summary = await runLoop({
				task: o.task,
				skipBuild: o.skipBuild,
				resume: o.resume,
				builderMessage: this.lastBuilderText,
				rounds: this.rounds,
				builder: this.withSteers("builder", o.images),
				simplifier: this.withSteers("simplifier"),
				signal: ctl.signal,
				handedOver: () => this.handingOver,
				onEvent: (role, e) => this.onAgentEvent(role, e),
				onPhase: (text) => this.emit({ type: "phase", text }),
				onTurnStart: (role) => this.beginTurn(role),
				onTurnEnd: (role, result) => this.endTurn(role, result),
			});
			const { resume, ...rest } = summary;
			if (resume) this.interrupted = { task: o.task, finishTask: o.finishTask, resume };
			if (rest.stopped === "no-suggestions" || rest.stopped === "max-rounds") {
				await this.finishTurn(ctl.signal, o.finishTask ?? o.task);
			}
			this.emit({ type: "loop-end", ...rest });
		} catch (e) {
			for (const role of ROLES) this.endTurn(role, { text: "", stopReason: "error" });
			this.emit({ type: "error", message: errorText(e) });
			this.emit({ type: "loop-end", rounds: 0, stopped: "error" });
		} finally {
			this.loopCtl = undefined;
			this.emitState();
		}
	}

	/** Stop the loop's simplifier at once and hand what it wrote so far to the builder; the loop carries on. */
	async handOver(): Promise<void> {
		if (!this.loopCtl || this.running.simplifier === undefined) throw new Error("The simplifier isn't reviewing in a loop right now.");
		this.handingOver = true;
		const interrupt = this.backends.simplifier.interrupt();
		for (const [id, p] of this.permissions) if (p.role === "simplifier") this.answerPermission(id, false);
		for (const [id, q] of this.questions) if (q.role === "simplifier") this.answerQuestion(id, undefined);
		await interrupt;
	}

	/** Interrupt whatever runs, abort the loop, deny pending permission requests. */
	async stop(): Promise<void> {
		for (const role of ROLES) this.sendNowPending[role] = false;
		// Interrupt first so a backend waiting on a permission answer sees the turn is cancelled, not just denied.
		this.loopCtl?.abort();
		const interrupts = ROLES.filter((r) => this.running[r] !== undefined).map((r) => this.active(r).interrupt());
		for (const id of this.permissions.keys()) this.answerPermission(id, false);
		for (const id of this.questions.keys()) this.answerQuestion(id, undefined);
		await Promise.all(interrupts);
	}

	// --- permissions ---

	private askPermission(role: Role, tool: string, summary: string): Promise<boolean> {
		const id = `p${++this.permSeq}`;
		return new Promise((resolve) => {
			this.permissions.set(id, { role, resolve });
			this.emit({ type: "permission", id, role, tool, summary });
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
		this.assertIdle(role);
		const { kind, model } = this.o.parseSpec(spec.trim());
		const old = this.backends[role];
		if (kind === old.kind) {
			await old.setModel(model);
			this.emit({ type: "info", role: paneOf(role), text: `${role === "planner" ? "Planner model" : "Model"} set to ${kind}:${model}.` });
		} else {
			const effort = kind !== "claude" ? undefined : role === "builder" ? this.o.builder.effort ?? "low" : role === "planner" ? this.config("planner").effort ?? DEFAULTS.planner.effort : undefined;
			this.backends[role] = this.make(role, kind, model, effort, false);
			if (role === "planner") this.clearPlan();
			else this.interrupted = undefined;
			if (role === "builder") this.lastBuilderText = undefined;
			await old.close().catch(() => {});
			this.emit({ type: "info", role: paneOf(role), text: `Switched to ${kind}:${model}. This is a new backend, so the conversation was lost.` });
		}
		this.usage[role] = undefined;
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(role);
	}

	async setEffort(role: AgentRole, effort: Effort): Promise<void> {
		if (!EFFORTS.includes(effort)) throw new Error(`Unknown effort "${effort}".`);
		this.assertIdle(role);
		await this.backends[role].setEffort(effort);
		this.emit({ type: "info", role: paneOf(role), text: `${role === "planner" ? "Planner effort" : "Effort"} set to ${effort}.` });
		this.emitState();
	}

	setFinish(finish: Finish) {
		if (!FINISHES.includes(finish)) throw new Error(`Finish must be one of ${FINISHES.join(", ")}.`);
		this.finish = finish;
		this.emitState();
	}

	setRounds(n: number) {
		if (!Number.isInteger(n) || n < 0 || n > 20) throw new Error("Rounds must be a whole number from 0 to 20.");
		this.rounds = n;
		this.emitState();
	}

	async reset(role?: Role): Promise<void> {
		const roles = role ? [role] : ROLES;
		for (const r of roles) this.assertIdle(r);
		this.interrupted = undefined;
		for (const r of roles) {
			await this.btwClose(r);
			await this.backends[r].reset();
			this.steerQueue[r] = [];
			delete this.peersSeen[r];
			if (r === "builder") {
				await this.backends.planner.reset();
				delete this.peersSeen.planner;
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

	/** Models for each backend kind currently in use, cached per kind. A kind whose listing fails is left out. */
	async listModels(): Promise<Partial<Record<BackendKind, ModelInfo[]>>> {
		for (const role of AGENT_ROLES) {
			const b = this.backends[role];
			if (this.modelCache[b.kind]) continue;
			try {
				this.modelCache[b.kind] = await b.listModels();
			} catch (e) {
				this.emit({ type: "error", role: paneOf(role), message: `Could not list ${b.kind} models: ${errorText(e)}` });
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
		if (!text.trim()) throw new Error("Type a question after /btw.");
		let chat = this.btws[role];
		if (chat?.busy) throw new Error("The side chat is still answering.");
		if (!chat) {
			const main = this.backends[role];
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
		const chat = this.btws[role];
		if (!chat) return;
		delete this.btws[role];
		this.emitBtw({ type: "btw", kind: "closed", role });
		await chat.backend.interrupt().catch(() => {});
		await chat.backend.close().catch(() => {});
	}

	async close(): Promise<void> {
		await Promise.all(ROLES.map((r) => this.btwClose(r)));
		this.stopUsagePolling();
		await this.stop().catch(() => {});
		await Promise.all(AGENT_ROLES.map((r) => this.backends[r].close().catch(() => {})));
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

/** The pane an agent's events show in. */
const paneOf = (role: AgentRole): Role => (role === "planner" ? "builder" : role);
