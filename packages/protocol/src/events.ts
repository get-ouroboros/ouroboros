// Session and side-chat events the server streams to the page, and the session state they carry. JSON-serialisable.

import type { AgentEvent, BackendKind, Effort, Finish, FileRef, ImageAttachment, OutstandingQuestion, PermissionAgent, Question, QuestionAnswer, Role, RoleInfo, SessionFeatures, SteerTarget } from "./types.ts";
import type { Usage } from "./usage.ts";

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
	busy: boolean;
	/** rounds, finish, loop, canContinueLoop, canHandOver: present exactly when features.loop is on. */
	rounds?: number;
	finish?: Finish;
	/** A loop is running. */
	loop?: boolean;
	/** A stopped loop can be continued from the step it was interrupted at (continueLoop). */
	canContinueLoop?: boolean;
	/** The loop's simplifier is reviewing and can be stopped with its review handed over (handOver). */
	canHandOver?: boolean;
	lastTask?: string;
	/** Short task title generated from the first builder message. */
	title?: string;
	/** The pane roles the session has (by id); the default app has builder and simplifier. */
	roles: Partial<Record<Role, RoleState>>;
	/** Absent when the session has no planner. */
	planner?: PlannerState;
	/** The session's agents in order, with their labels; the first with a pane is the primary. */
	agents: RoleInfo[];
	/** Which optional parts the session supports; the page hides the controls of those that are off. */
	features: SessionFeatures;
	/** Opaque data from the embedding app (SessionOptions.extra / Session.setExtra), passed through untouched. */
	extra?: Record<string, unknown>;
}

/** Everything the page renders. JSON-serialisable. */
export type SessionEvent =
	| { type: "state"; state: SessionState }
	/** mid: set when the message can be edited (see the "edit" client message); checkpoint: the server's opaque
	 *  rewind point for it (Backend.checkpoint). */
	| { type: "user"; role: Role; text: string; source: "chat"; images?: ImageAttachment[]; files?: FileRef[]; mid?: string; checkpoint?: string }
	/** A message sent while the role was working. queued: the backend could not take it mid-turn, so it waits
	 *  for the role's next prompt (see steer-delivered). turn: the role's running turn when it was sent, so the page
	 *  places it among that turn's output at this point rather than after the whole turn. tracked: injected, and a
	 *  steer-delivered (injected) or steer-undelivered event will follow once the backend knows its fate. after: sent
	 *  with /after; it waits for the loop (or the running turn) to end and then goes as a turn of its own. */
	| { type: "user"; role: Role; text: string; source: "steer"; id: string; queued: boolean; turn?: number; images?: ImageAttachment[]; files?: FileRef[]; to?: SteerTarget; tracked?: boolean; after?: boolean }
	/** The user's answers to question request id, as a chat line per question; follows its question-resolved. */
	| { type: "user"; role: Role; text: string; source: "question"; id: string }
	/** Steers the model has received: queued ones handed to the backend (turn is the turn that carries them; they
	 *  move there in the transcript), or tracked ones it took mid-turn (they stay in place). */
	| { type: "steer-delivered"; role: Role; ids: string[]; turn?: number }
	/** A steer the backend took mid-turn but whose turn ended before the model received it. */
	| { type: "steer-undelivered"; role: Role; id: string }
	/** A queued steer the user withdrew before it was delivered. */
	| { type: "steer-cancelled"; role: Role; id: string }
	/** agent/model: set when the planner runs this builder-pane turn (plan mode). */
	| { type: "turn-start"; role: Role; turn: number; agent?: "planner"; model?: string }
	| { type: "agent"; role: Role; turn: number; event: AgentEvent }
	| { type: "turn-end"; role: Role; turn: number; stopReason: string; costUsd?: number }
	/** role: set when the phase heads one pane only (the opening build, the finish turn); otherwise it shows in every pane. */
	| { type: "phase"; text: string; role?: Role }
	| { type: "loop-end"; rounds: number; stopped: string; costUsd?: number }
	/** Questions the role's agents queued with submit_question, shown once the loop (or the turn, with no loop)
	 *  finished; one event per pane. */
	| { type: "outstanding-questions"; role: Role; questions: OutstandingQuestion[] }
	| { type: "permission"; id: string; role: Role; tool: string; summary: string; detail?: string; agent?: PermissionAgent }
	| { type: "permission-resolved"; id: string; allow: boolean }
	| { type: "question"; id: string; role: Role; questions: Question[] }
	/** answers is undefined when the user dismissed the questions (or they were cancelled). */
	| { type: "question-resolved"; id: string; answers?: QuestionAnswer[] }
	| { type: "cleared"; role: Role }
	/** The role's chat message mid and everything after it in the role's transcript were removed (an edit). */
	| { type: "rewound"; role: Role; mid: string }
	| { type: "info"; role?: Role; text: string; /** Set on model/effort change notes: "model:<role>" or "effort:<role>". */ setting?: string }
	| { type: "error"; role?: Role; message: string };

/** What the simplifier replies when it has nothing left to suggest; ends the loop (the page hides the bare marker). */
export const NO_SUGGESTIONS = "NO_SUGGESTIONS";
