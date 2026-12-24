// Session and side-chat events the server streams to the page, and the session state they carry. JSON-serialisable.

import type { AgentEvent, BackendKind, Effort, Finish, ImplementerSettings, FileRef, ImageAttachment, OutstandingQuestion, PeerSender, FixedRole, SessionPullRequest, PermissionAgent, PermissionRequest, Question, QuestionAnswer, Role, RoleInfo, SessionFeatures, SteerTarget, Wakeup } from "./types.ts";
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
	/** The role's last chat turn was stopped, failed or cut off by a server restart and can be picked up (continueTurn). Absent otherwise. */
	canContinue?: boolean;
	/** The wakeup the role's agent scheduled for itself and that has not fired yet (see BackendOptions.onWakeup). Absent otherwise. */
	wakeup?: Wakeup;
	/** What the user may not change for this role (RoleOption.fixed). Absent when nothing is fixed. reason: why, shown
	 *  instead of the default refusal. The page hides the model picker and /model for model, the effort control and
	 *  /effort for effort. */
	fixed?: FixedRole;
	/** The role's side chat (/btw) is off (Session.setSideChat). reason: why, shown when the user tries. Absent while it is on. */
	sideChatOff?: { reason?: string };
}

export interface SessionState {
	cwd: string;
	yolo: boolean;
	busy: boolean;
	/** The session's Loop switch: whether a message to the primary agent starts a loop. This and rounds, finish, loop,
	 *  canContinueLoop, canHandOver: present exactly when features.loop is on. */
	loopEnabled?: boolean;
	rounds?: number;
	finish?: Finish;
	/** The primary agent's implementer subagents' model and effort; present exactly when its backend has them
	 *  (Claude). */
	implementer?: ImplementerSettings;
	/** Research mode (the builder only reads and answers); present only when the primary's backend supports it. */
	research?: boolean;
	/** A loop is running. */
	loop?: boolean;
	/** A stopped or failed loop can be continued from the step it was interrupted at (continueLoop). */
	canContinueLoop?: boolean;
	/** The loop's simplifier is reviewing and can be stopped with its review handed over (handOver). */
	canHandOver?: boolean;
	lastTask?: string;
	/** Short task title generated from the first builder message. */
	title?: string;
	/** The roles the session has (by id); the default app has builder and simplifier. */
	roles: Partial<Record<Role, RoleState>>;
	/** The session's agents in order, with their labels; the first is the primary. */
	agents: RoleInfo[];
	/** Which optional parts the session supports; the page hides the controls of those that are off. */
	features: SessionFeatures;
	/** Opaque data from the embedding app (SessionOptions.extra / Session.setExtra), passed through untouched. */
	extra?: Record<string, unknown>;
	/** Pull requests the session's agents created, oldest first; absent when none (see SessionPullRequest). */
	prs?: SessionPullRequest[];
}

/** Everything the page renders. JSON-serialisable. ts: when the event happened (epoch ms), stamped by the session;
 *  absent on events saved before it existed. */
export type SessionEvent = SessionEventBody & { ts?: number };

type SessionEventBody =
	| { type: "state"; state: SessionState }
	/** mid: set when the message can be edited (see the "edit" client message); checkpoint: the server's opaque
	 *  rewind point for it (Backend.checkpoint). loop: set on a message that started a loop: editing it reruns the loop.
	 *  passes: on such a message, the most passes the loop runs (`/super-loop`); absent for a single one.
	 *  checkpoints: on such a message, the other loop roles' rewind points when it was sent. hidden: sent for the agent
	 *  only. It is saved with the history like any message, but the page shows no bubble for it. */
	| { type: "user"; role: Role; text: string; source: "chat"; hidden?: true; images?: ImageAttachment[]; files?: FileRef[]; mid?: string; checkpoint?: string; loop?: true; passes?: number; checkpoints?: Partial<Record<Role, string>> }
	/** A message sent while the role was working. queued: the backend could not take it mid-turn, so it waits
	 *  for the role's next prompt (see steer-delivered). turn: the role's running turn when it was sent, so the page
	 *  places it among that turn's output at this point rather than after the whole turn. tracked: injected, and a
	 *  steer-delivered (injected) or steer-undelivered event will follow once the backend knows its fate. cancellable: with tracked, it can still be
	 *  withdrawn (cancelSteer) until the model receives it. after: sent
	 *  with /after; it waits for the loop (or the running turn) to end and then goes as a turn of its own. hidden: sent
	 *  for the agent only; saved with the history, but the page shows no bubble for it. */
	| { type: "user"; role: Role; text: string; source: "steer"; id: string; queued: boolean; turn?: number; images?: ImageAttachment[]; files?: FileRef[]; to?: SteerTarget; tracked?: boolean; cancellable?: true; after?: boolean; hidden?: true; from?: PeerSender }
	/** The user's answers to question request id, as a chat line per question; follows its question-resolved. */
	| { type: "user"; role: Role; text: string; source: "question"; id: string }
	/** The user's instructions for the reviewer in a review-only loop (`/review <prompt>`), shown in the reviewer's pane.
	 *  Not editable or resendable: an edit there would rewind the reviewer, not rerun the loop. */
	| { type: "user"; role: Role; text: string; source: "review" }
	/** A wakeup the role's agent scheduled for itself fired (RoleState.wakeup): text is the prompt it scheduled
	 *  (the `<<autonomous-loop-dynamic>>` sentinel as sent), reason its reason. Not editable or resendable. */
	| { type: "user"; role: Role; text: string; source: "wakeup"; reason?: string }
	/** A message another session's agent sent, which the user approved: text is the message as written (not the prompt
	 *  the agent got), from the sending session. Starts a turn on an idle role; not editable or resendable. */
	| { type: "user"; role: Role; text: string; source: "peer"; from: PeerSender }
	/** Steers the model has received: queued ones handed to the backend (turn is the turn that carries them; they
	 *  move there in the transcript), or tracked ones it took mid-turn (they stay in place). */
	| { type: "steer-delivered"; role: Role; ids: string[]; turn?: number }
	/** A steer the backend took mid-turn but whose turn ended before the model received it. */
	| { type: "steer-undelivered"; role: Role; id: string }
	/** A queued steer the user withdrew before it was delivered. */
	| { type: "steer-cancelled"; role: Role; id: string }
	| { type: "turn-start"; role: Role; turn: number }
	| { type: "agent"; role: Role; turn: number; event: AgentEvent }
	/** canContinue: the turn was stopped or failed outside a loop step (or cut off by a restart) and can be picked up with
	 *  continueTurn; saved with the transcript so a restored session offers it again. */
	| { type: "turn-end"; role: Role; turn: number; stopReason: string; costUsd?: number; canContinue?: boolean }
	/** role: set when the phase heads one pane only (the opening build, the finish turn); otherwise it shows in every pane. */
	| { type: "phase"; text: string; role?: Role }
	/** rounds, costUsd: of the whole loop, over all its passes. passes: the passes started, set only on a repeated loop (`/super-loop`, `/loop-review`). */
	| { type: "loop-end"; rounds: number; stopped: string; costUsd?: number; passes?: number }
	/** Questions the role's agents queued with submit_question, shown once the loop (or the turn, with no loop)
	 *  finished; one event per pane. id: set on events emitted since blocks could be resolved (older history lacks
	 *  it), matched by outstanding-resolved. */
	| { type: "outstanding-questions"; role: Role; questions: OutstandingQuestion[]; id?: string }
	/** The agent withdrew the question with this id (OutstandingQuestion.id) from the open block `id` with
	 *  cancel_question. When every question of a block is withdrawn the block is closed (no outstanding-resolved). */
	| { type: "outstanding-withdrawn"; role: Role; id: string; question: string }
	/** The user answered (answered: true) or dismissed the outstanding-questions block with this id. */
	| { type: "outstanding-resolved"; role: Role; id: string; answered: boolean }
	| { type: "permission"; id: string; role: Role; tool: string; summary: string; detail?: string; agent?: PermissionAgent; message?: PermissionRequest["message"] }
	| { type: "permission-resolved"; id: string; allow: boolean }
	| { type: "question"; id: string; role: Role; questions: Question[] }
	/** answers is undefined when the user dismissed the questions (or they were cancelled). */
	| { type: "question-resolved"; id: string; answers?: QuestionAnswer[] }
	| { type: "cleared"; role: Role }
	/** The role's chat message mid and everything after it in the role's transcript were removed (an edit). events:
	 *  set when other panes were rewound too, or when the message was hidden (it has no bubble to cut from): the
	 *  whole remaining history, to replay in place of every pane. */
	| { type: "rewound"; role: Role; mid: string; events?: SessionEvent[] }
	| { type: "info"; role?: Role; text: string; /** Set on model/effort change notes: "model:<role>" or "effort:<role>". */ setting?: string }
	| { type: "error"; role?: Role; message: string };

/** What the simplifier replies when it has nothing left to suggest; ends the loop (the page hides the bare marker). */
export const NO_SUGGESTIONS = "NO_SUGGESTIONS";
