// UI-free session state: the two agents, the loop, permissions, and an event stream with history.

import { resolve as resolvePath } from "node:path";
import { wakeupPrompt } from "./wakeup.ts";
import { runLoop, type LoopResume, type LoopSummary } from "./loop.ts";
import { parseFiles, saveFiles, withFileNote } from "./files.ts";
import { parseImages } from "./images.ts";
import { PullRequestTracker } from "./pull-requests.ts";
import type { Usage } from "@get-ouroboros/ouroboros-protocol/usage";
import { permissionDetail } from "@get-ouroboros/ouroboros-protocol/notification";
import type { BtwEvent, RoleState, SessionEvent, SessionState } from "@get-ouroboros/ouroboros-protocol/events";
import { type AgentCommand, type AgentEvent, type Backend, type BackendKind, type BackendOptions, DEFAULTS, type Effort, EFFORTS, FINISHES, type FileRef, type Finish, type FixedRole, isValidRounds, normalizeSessionTitle, type ImageAttachment, type ImplementerSettings, isValidImplementerModel, isValidPasses, type ModelInfo, OTHER_OPTION, type OutstandingQuestion, type PeerSender, type PermissionRequest, type PullRequestStatus, type Question, type QuestionAnswer, type Role, type RoleInfo, type SessionFeatures, type SessionPullRequest, type SessionSummary, type SessionWaiting, type SteerTarget, type TurnResult, type Wakeup, turnOk, imageMimeType, inputPath, isReadTool } from "@get-ouroboros/ouroboros-protocol/types";

export type { BtwEvent, RoleState, SessionEvent, SessionState };

/** One agent of a session (SessionOptions.roles). */
export interface RoleOption {
	id: Role;
	/** Shown on the page. Default: the id, capitalised. */
	label?: string;
	/** `kind:model`. */
	spec: string;
	effort?: Effort;
	/** The user chose this model, so it gets no fallback chain. */
	explicit?: boolean;
	/** Models to try when spec's model is unavailable, while the role runs it. */
	fallbacks?: string[];
	/** The user may not change the role's model (setModel, chat's spec, and for the primary agent setImplementer)
	 *  and/or effort (setEffort, chat's effort): the Session refuses, the page hides the controls. Fallbacks still apply.
	 *  reason: the refusal's text (default "The <label>'s model is fixed."). */
	fixed?: FixedRole;
}

const SIMPLIFIER = "simplifier";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A parsed /tag command; undefined when the text is not one. Throws the usage error for a malformed /tag. */
function parseTagCommand(text: string): { push: boolean; name?: string } | undefined {
	// Any whitespace may follow /tag, as the composer allows (e.g. a newline).
	const m = /^\/tag(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (!m) return undefined;
	const words = m[1] ? m[1].split(/\s+/) : [];
	const push = words[0] === "push";
	const args = push ? words.slice(1) : words;
	// One name, made of characters a git tag name can hold and a shell won't read as syntax.
	if (args.length > 1 || (args[0] && !/^[\w][\w.+/-]*$/.test(args[0]))) throw new Error(TAG_USAGE);
	return { push, ...(args[0] && { name: args[0] }) };
}
const TAG_USAGE = "Usage: /tag [push] [name]";

/** What /tag sends the agent instead of the typed text. */
export function tagPrompt(push: boolean, name?: string): string {
	return (
		"Create a new tag on the current commit (HEAD) of this git repository. " +
		(name
			? `Use exactly the name \`${name}\`. `
			: "Choose the next name in the repository's existing tag scheme: inspect e.g. `git tag --sort=-creatordate`, " +
				"`git describe --tags --abbrev=0` and the commits since that tag. Bump the semantic version as those commits " +
				"warrant (breaking change: major, feature: minor, otherwise patch) and keep the existing prefix, such as `v`. " +
				"If a version file (package.json etc.) names a version that has no tag yet, that version is the natural choice. " +
				"With no tags at all, use the version file's version, or `v0.1.0`. ") +
		"Use an annotated tag (`git tag -a <name> -m <short message>`) unless the repository's existing tags are lightweight. " +
		"Never move, overwrite or delete a tag (no -f, no -d), and don't create a tag just to test a name; if the chosen " +
		"name already exists, stop and say so. " +
		"Don't commit, amend or create branches. If there are uncommitted changes, tag HEAD anyway and mention that they " +
		"aren't part of the tag. If this isn't a git repository or HEAD has no commit, do nothing and say why. " +
		(push
			? "Once the tag exists, push only that tag (`git push <remote> refs/tags/<name>`) to the remote the current " +
				"branch tracks, else `origin`, as a command of its own: never chain it to the `git tag` command, so a declined " +
				"push can't keep the tag from being created. Never use `--tags`, `--force`, `--no-verify` or " +
				"`--mirror`, and never push branches. If the push is declined for any reason (the permission check or " +
				"auto-review blocks the command, the user denies it, or the remote rejects it: no remote, authentication " +
				"failure, rejected ref, hook), don't retry it and don't look for another way to push (a different command, " +
				"remote, URL or flags, a script, or asking a subagent). Don't delete the local tag either. Stop and reply " +
				"saying that the tag was created locally but not pushed, why, and the exact command the user can run to push " +
				"it, in a code block labeled `sh` (```sh) so the UI can run it. On success, reply with one line: the tag name, its commit, and the remote it was pushed to."
			: "Don't push anything. Reply with one line: the tag name and the commit it points to.")
	);
}

const RESEARCH_LOOP_ERROR = "Research mode is on: send /research to turn it off before running the loop.";

const PASSES_ERROR = "Passes must be a whole number from 1 to 20.";

/** Where a repeated loop (`/super-loop`, or `/loop-review` for a review without a build) stands: the pass it is on, and the most it runs. report: the previous
 *  pass's delivery reply. */
type Pass = { pass: number; of: number; report?: string };

/** Follows the task in the build prompt of a repeated loop's later passes, whose builder starts a fresh conversation.
 *  The report also tells it about a pull request to update: FINISH_STEPS.pr only updates one opened in the conversation. */
const passNote = ({ pass, of, report }: Pass) =>
	`(This is pass ${pass} of ${of} of the same task. Earlier passes, in conversations you can't see, already delivered their work: look at the current code (and the recent history) and carry the task further. If nothing is left to do, change nothing and say so.)` +
	(report ? `\n\nThe previous pass's delivery report follows. A pull request named in it counts as one you opened earlier in this conversation.\n<previous_delivery_report>\n${report.trim()}\n</previous_delivery_report>` : "");

/** For the reviewer of a repeated review's later passes: the work is committed by then, so the diff alone may show nothing. */
const reviewPassNote = ({ pass, of }: Pass) =>
	`(This is pass ${pass} of ${of} of reviewing the same work. Earlier passes, in conversations you can't see, already applied and delivered their findings, so the diff may be empty: find the work's commits in the recent history and review all of that work as it is now, not only the last delivery.)`;

/** The images of a loop's task. sent: the builder's current conversation has them. */
type TaskImages = { list: ImageAttachment[]; sent: boolean };

/** A role's scheduled wakeup: waiting on its timer, or due (its time came while the role was busy; it fires once the
 *  role is idle). */
type PendingWakeup = { wakeup: Wakeup; timer: ReturnType<typeof setTimeout> } | { wakeup: Wakeup; due: true };

export type BackendFactory = (
	kind: BackendKind,
	opts: Pick<BackendOptions, "role" | "model" | "effort" | "implementer" | "research" | "yolo" | "askPermission" | "askQuestion"> & Partial<Pick<BackendOptions, "resumeSessionId" | "fallbackModels" | "onNewConversation" | "outstandingQuestions" | "suggestSessions" | "notifyUser" | "onWakeup">> & {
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

/** Sent by Session.continueTurn to an agent whose chat turn was interrupted. */
export const CONTINUE_TURN_NOTE = "Your previous turn was interrupted before it finished. Continue from where you left off.";

/** What the builder does to deliver its changes, by finish mode; custom has its own wording (customSteps). */
const FINISH_STEPS: Record<Exclude<Finish, "custom">, string> = {
	multi:
		"If this is a git repository with uncommitted changes from this session, commit them " +
		ATOMIC_COMMITS +
		" If the tree is clean or this isn't a git repository, do nothing. Reply with one line per commit you made.",
	pr:
		"Deliver the changes as a pull request. If you already opened a pull request earlier in " +
		"this conversation and it is still open (check with `gh pr view <number or branch> --json state`), update it " +
		"instead of opening a new one: switch to its branch if you aren't on it, commit there, push, and don't run " +
		"`gh pr create`; edit its title or body with `gh pr edit` only if they no longer describe the changes. " +
		"Otherwise, if you are on the default branch, create a feature branch first. Commit the changes made in this " +
		"session " +
		ATOMIC_COMMITS +
		" Use a single commit when the changes form one concern. Push the branch with -u and, for a new pull request, " +
		"open it with `gh pr create` and a clear title and body. Reply with the pull request URL. If a step fails, " +
		"stop and say which step failed and why.",
};

/** Custom delivery, as the task repeated below the prompt says or, with no task to repeat, as the conversation does. */
const customSteps = (fromTask: boolean) =>
	(fromTask
		? "Deliver the changes the way the user's original task (repeated below) asks for, "
		: "Deliver the changes the way the user asked for in this conversation, ") +
	"for example a commit, a pull request, or leaving them uncommitted. When committing, stage only " +
	"changes made in this session, never ones you didn't make. Follow any commit conventions of the repository " +
	`or user. If ${fromTask ? "the task doesn't" : "the user didn't"} say how to deliver the changes, do nothing. Reply with one line saying what you ` +
	"did (with the pull request URL if you opened one). If a step fails, stop and say which step failed and why.";

const LOOP_FINISHED = "The loop is finished.";
const SHIP_NOW = "The user asked you to deliver your changes now.";

/** The opener, then the delivery steps for the finish mode; custom points at the task (fromTask) or the conversation. */
function finishHead(opener: string, finish: Finish, fromTask: boolean): string {
	return `${opener} ${finish === "custom" ? customSteps(fromTask) : FINISH_STEPS[finish]}`;
}

/** The delivery turn's prompt; custom repeats the task below it when there is one. */
function finishPrompt(opener: string, finish: Finish, task?: string): string {
	const head = finishHead(opener, finish, !!task);
	return finish === "custom" && task ? `${head}\n\nOriginal task:\n${task}` : head;
}

/** The builder's last turn of a finished loop that has a task, by finish mode (custom is followed by that task). */
export const FINISH_PROMPTS = Object.fromEntries(FINISHES.map((f) => [f, finishHead(LOOP_FINISHED, f, true)])) as Record<Finish, string>;

const FINISH_PHASES: Record<Finish, string> = { multi: "Committing", pr: "Opening the pull request", custom: "Delivering the changes" };

/** A session's starting point for a fork of it (Session.forkSource). */
export interface SessionFork {
	/** The source's roles with their current spec and effort (the shape of saved workspace preferences). */
	roles: Partial<Record<Role, { spec: string; effort?: Effort }>>;
	rounds: number;
	finish: Finish;
	implementer: ImplementerSettings;
	/** Research mode was on in the source; the fork starts in it too. */
	research?: boolean;
	/** The source's Loop switch. */
	loopEnabled: boolean;
	/** Per role, the forked conversation (a copy made when the fork was taken) the new session resumes. */
	resume: Partial<Record<Role, string>>;
	restore: NonNullable<SessionOptions["restore"]>;
	/** Names the roles whose conversation the fork can't continue (their backend can't fork): they start fresh. */
	note?: string;
}

export interface SessionOptions {
	create: BackendFactory;
	/** The largest non-image file, in bytes, read on each message so a changed setting applies at once; Infinity means no
	 *  limit. This is what enforces it. A host that passes `maxFileBytes` to startServer must pass the same limit here
	 *  (in a multi-user host, the SessionManager builder's `owner` is the principal). Default MAX_FILE_BYTES. */
	maxFileBytes?: () => number;
	parseSpec: (spec: string) => { kind: BackendKind; model: string };
	cwd: string;
	/** The session's agents, in order, each with its own pane; the first is the primary one (plain chat, the loop's
	 *  builder, titles). The loop's reviewer is the role "simplifier". When given, builder/simplifier below are
	 *  ignored. */
	roles?: RoleOption[];
	/** Without roles: the builder (required), and optionally the simplifier. */
	builder?: { spec: string; effort?: Effort };
	simplifier?: { spec: string; effort?: Effort };
	/** Default: loop when there is a simplifier role; questions, suggestions and research on. Off, the agents get no
	 *  outstanding-questions / suggest-sessions tool, and research mode is unavailable (this option, forks and
	 *  setResearch included). */
	features?: Partial<SessionFeatures>;
	/** Opaque data reported in SessionState.extra (see setExtra). */
	extra?: Record<string, unknown>;
	/** Backend kinds the app supports: listModels probes only these (through `create`, with `side: true`) for
	 *  kinds no role runs yet. Default: claude and agy. */
	kinds?: readonly BackendKind[];
	/** Loop rounds (default DEFAULTS.rounds); only used when features.loop is on. */
	rounds?: number;
	finish?: Finish;
	/** The primary agent's implementer subagents (default DEFAULTS.implementer); used when its backend has them. */
	implementer?: ImplementerSettings;
	/** Start with the primary agent in research mode (a restored saved session or a fork); dropped when its backend has none. */
	research?: boolean;
	yolo?: boolean;
	/** The Loop switch: whether a message to the primary agent starts a loop (default true). */
	loopEnabled?: boolean;
	/** Called with a role's conversation (its events) just before /clear drops it, before the backend is reset, so the
	 *  app can keep it. Not called when the role has no events. A throwing callback is ignored. */
	onArchive?: (a: { role: Role; events: SessionEvent[] }) => void;
	historyLimit?: number;
	/** Writes a short title for the task (see title.ts) from its text, images and attached files' names. Without it the
	 *  session has no generated title. */
	generateTitle?: (text: string, cwd: string, images?: ImageAttachment[], files?: readonly string[]) => Promise<string | undefined>;
	/** Transcript of a resumed session: becomes history() so the page shows it as before the restart. resumed: the
	 *  roles whose backend continues the saved conversation (omitted: all); the others start fresh, so their
	 *  interrupted turns can't be continued. */
	restore?: SessionTranscript & { resumed?: readonly Role[] };
	/** Old role id -> current role id, for transcripts saved before a role was renamed: restore's events are moved
	 *  to the new id. loadSaved takes the same map for the saved session's roles. */
	roleAliases?: Record<string, Role>;
	/** Status of other sessions working in the same directory, or undefined when there are none. Prepended to an
	 *  agent's next prompt whenever it differs from what that agent last saw. */
	peers?: () => string | undefined;
	/** Where images a restored transcript references by ref are read from (SessionStore.images). */
	images?: { get(ref: string): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | undefined };
	/** Reads a pull request's status (`gh pr view`) for the sidebar; undefined when it can't be read (the fields stay as
	 *  they were). Default: the gh CLI, run in the session's directory. Unused when features.pullRequests is off. */
	readPullRequest?: (url: string, cwd: string) => Promise<PullRequestStatus | undefined>;
}

/** The model a kind's model-listing probe is created with. */
const PROBE_MODELS: Record<BackendKind, string> = { claude: "claude-opus-5-5", agy: "gemini-4-neon-medium" };

/** Tool events in history that keep their input/output (each up to ~8 KB). */
const DETAILED_TOOL_EVENTS = 500;

/** The notice a reset leaves in the log; archiving skips it. */
const FRESH_CONVERSATION_TEXT = "Started a fresh conversation.";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The number in a prefixed id such as "p12" (0 when there is none). */
const idNumber = (id: string) => Number(id.slice(1)) || 0;

/** The items without those at the given indices (anything but an in-range integer is ignored); undefined when none are left. */
function without<T>(items: T[] | undefined, drop: number[] | undefined): T[] | undefined {
	const kept = items?.filter((_, i) => !drop?.includes(i));
	return kept?.length ? kept : undefined;
}

/** A session's transcript as saved and restored: the events, its title (titleManual: set by /rename) and last task. */
export interface SessionTranscript {
	events: SessionEvent[];
	title?: string;
	titleManual?: boolean;
	lastTask?: string;
	/** Pull requests the session's agents created, oldest first. */
	prs?: SessionPullRequest[];
}

/** Whether the event is a message that requests the session's title when it has none: /review instructions, or a
 *  chat message of the primary (role) with images, files or text that is not a /tag. A malformed /tag in a log can only
 *  predate /tag (chat refuses one), when it was sent as text. */
function titled(e: SessionEvent, role: Role): boolean {
	if (e.type === "user" && e.source === "review") return !!e.text.trim();
	if (e.type !== "user" || e.source !== "chat" || e.hidden || e.role !== role) return false;
	if (!e.text.trim()) return !!(e.images?.length || e.files?.length);
	try {
		return !parseTagCommand(e.text);
	} catch {
		return true;
	}
}
/** A chat message that started a loop. */
const isLoopMsg = (e: SessionEvent): e is Extract<SessionEvent, { type: "user"; source: "chat" }> => e.type === "user" && e.source === "chat" && !!e.loop;

/** The task a loop message gives the builder: its text with a note on its files, or a note on its images alone. */
const loopTask = (typed: string, images: ImageAttachment[] | undefined, files: FileRef[] | undefined) =>
	withFileNote(typed, files) || (images?.length ? "See the attached image" + (images.length > 1 ? "s." : ".") : undefined);

type TrackedSteer = { state: "pending"; role: Role; cancel: () => Promise<boolean> } | { state: "cancelling"; role: Role; delivered?: boolean } | { state: "cancelled"; role: Role };

const deliveryEvent = (role: Role, id: string, ok: boolean): SessionEvent => (ok ? { type: "steer-delivered", role, ids: [id] } : { type: "steer-undelivered", role, id });

export class Session {
	private backends = {} as Record<Role, Backend>;
	/** Every agent, in order, with its config. */
	private roleDefs: (RoleOption & { label: string })[];
	/** Every role's id, in order (each has a pane). */
	private panes: Role[];
	/** The first role: plain chat, the loop's builder, titles. */
	readonly primary: Role;
	readonly features: SessionFeatures;
	private extraData?: Record<string, unknown>;
	private running: Record<string, number | undefined> = {};
	private lastTurn: Record<string, number> = {};
	/** Background tasks running now (task id -> its pane role and description); a turn's tasks end with it. */
	private bgTasks = new Map<string, { role: Role; description: string; detached?: boolean }>();
	private turnSeq = 0;
	private loopCtl?: AbortController;
	/** Whether the role's running turn was begun by the loop (a step of it): such a turn is not continuable, while a chat
	 *  turn that ends during a loop (the builder's, when /review started beside it) is. */
	private loopTurn: Record<string, boolean> = {};
	/** Settles when the role's running chatTurn has ended its turn; the loop's step on that role waits for it. */
	private chatEnded: Record<string, Promise<void> | undefined> = {};
	/** The wakeup each role's agent scheduled (ScheduleWakeup) and has not fired yet. Not persisted: a wakeup does not
	 *  survive a server restart. */
	private wakeups: Partial<Record<Role, PendingWakeup>> = {};
	/** Set by handOver: the loop's cancelled simplifier turn passes its partial review on. */
	private handingOver = false;
	/** While the running loop is in a builder step (build or apply): starts the reviewer's next review beside it (see LoopOptions.onEarlyReview). */
	private earlyReview?: () => boolean;
	/** The running loop's instructions for the reviewer (a /review prompt, also added while it runs). */
	private loopFocus?: string;
	/** The running loop (its current pass, when repeated) is on its delivery turn. */
	private loopFinishing = false;
	/** The simplifier's conversation was cleared since its last loop review: its next review is a first-round one. */
	private reviewerCleared = false;
	/** The simplifier ran a turn in this loop (over its continuations) since it began or last got a fresh context. */
	private loopReviewed = false;
	/** Resets in flight per role: the loop waits for one before starting that role's turn. */
	private resetting: Partial<Record<Role, Promise<void>>> = {};
	private permissions = new Map<string, { role: Role; req: PermissionRequest; resolve: (allow: boolean) => void }>();
	private permSeq = 0;
	private questions = new Map<string, { role: Role; questions: Question[]; resolve: (answers: QuestionAnswer[] | undefined) => void }>();
	private questionSeq = 0;
	private outstandingSeq = 0;
	/** "Outstanding questions" blocks not yet answered or dismissed, by event id. Kept apart from the log, so a block
	 *  trimmed from it (historyLimit) can still be resolved from a tab that shows it. */
	private openOutstanding = new Map<string, Role>();
	/** The ids of the not yet withdrawn questions of each open block (those that have one), by block id. Apart from the
	 *  log like openOutstanding; a block whose set empties (every question withdrawn) is closed. */
	private openQuestionIds = new Map<string, Set<string>>();
	/** Each role's agent commands, kept until its backend is replaced. */
	private commandCache: Partial<Record<Role, AgentCommand[]>> = {};
	private modelCache: Partial<Record<BackendKind, ModelInfo[]>> = {};
	private listeners = new Set<(e: SessionEvent) => void>();
	private log: SessionEvent[] = [];
	private detailed: SessionEvent[] = []; // logged tool events that still carry input/output
	/** Steers the backend could not take mid-turn; prepended to the role's next prompt. */
	private steerQueue: Record<string, { id: string; text: string; images?: ImageAttachment[]; plain?: boolean }[]> = {};
	/** Messages sent with /after: each role gets them as a turn of its own once the loop (or its running turn) ends.
	 *  A "tag" item is a queued /tag (text holds its expanded prompt): it runs as a turn of its own, apart from the others. */
	private afterQueue: Record<string, ({ kind: "message"; id: string; text: string; images?: ImageAttachment[] } | { kind: "tag"; id: string; text: string })[]> = {};
	/** Questions agents queued with submit_question; emitted once the loop (or the turn, with no loop) ends. */
	private outstanding: { id: string; q: OutstandingQuestion }[] = [];
	private steerSeq = 0;
	/** Tracked steers (taken mid-turn) by id, until their delivery settles: pending (can be withdrawn), cancelling (a
	 *  cancel is in flight; `delivered` is the delivery outcome that arrived meanwhile) or cancelled (steer-cancelled
	 *  was emitted; the delivery settling later is silent). */
	private trackedSteers = new Map<string, TrackedSteer>();
	/** Last id given to an editable chat message (SessionEvent mid). */
	private msgSeq = 0;
	/** Set by sendNow: the interrupted chat turn is followed by one carrying the queued steers. */
	private sendNowPending: Record<string, boolean> = {};
	/** Where the last loop was stopped, for continueLoop. Cleared when the conversation it belongs to changes.
	 *  passes: the pass of a repeated loop it was stopped in. skipBuild: the loop only reviews, so later passes don't build. */
	private interrupted?: { task?: string; reviewFocus?: string; skipBuild?: boolean; images?: TaskImages; resume: LoopResume; passes?: Pass };
	/** Roles whose last chat turn was stopped, failed or cut off by a restart, for continueTurn. Cleared when their conversation changes. */
	private continuable: Partial<Record<Role, boolean>> = {};
	private historyLimit: number;
	/** Absolute paths of image files an agent read this session: the only files the server serves as previews. */
	private readImages = new Set<string>();
	private usage: Partial<Record<Role, Usage>> = {};
	/** The backend's model when its running turn began, to notice a change the backend made by itself. */
	private turnModel: Partial<Record<Role, string>> = {};
	/** Roles whose backend started a new conversation by itself (reported by onNewConversation) since the flag was last cleared. */
	private newConversation = new Set<Role>();
	private usageTimer?: ReturnType<typeof setInterval>;
	private usageSeq: Record<string, number> = {};
	/** Undefined when features.pullRequests is off. */
	private prs?: PullRequestTracker;
	rounds: number;
	finish: Finish;
	implementer: ImplementerSettings;
	/** Research mode: the primary only reads and answers in the chat (see Backend.setResearch). Kept in step with the
	 *  primary's backend: change it through setResearch only. */
	private research = false;
	/** Roles whose side chat is off (setSideChat), with the reason given. */
	private sideChatOff: Partial<Record<Role, { reason?: string }>> = {};
	/** YOLO: agents run tools without asking permission (see Backend.setYolo). Backends made later get it from make(). */
	private yolo = false;
	private loopEnabled = true;
	lastTask?: string;
	lastBuilderText?: string;
	title?: string;
	/** Bumped on reset so a title generated for the old conversation is dropped. */
	private titleSeq = 0;
	private titleRequested = false;
	/** The message the generated title was requested from, while it is in the log: an edit of the primary that takes
	 *  it away titles the session again. Undefined when none was requested, or when it left the log otherwise (trimmed
	 *  by historyLimit, a reset of another pane, an edit of another pane), so no edit replaces the title. */
	private titleSource?: SessionEvent;
	/** Whether the title was set by /rename: nothing generated or reset replaces it. */
	private titleManual = false;
	/** Open side chats, one per role; each has its own throwaway backend. */
	private btws: Partial<Record<Role, BtwChat>> = {};
	private btwListeners = new Set<(e: BtwEvent) => void>();
	/** The peer note each role last received (see SessionOptions.peers). */
	private peersSeen: Partial<Record<Role, string>> = {};

	/** Where the images of a restored transcript are read from (SessionOptions.images). */
	get images(): SessionOptions["images"] {
		return this.o.images;
	}

	constructor(private o: SessionOptions) {
		this.rounds = o.rounds ?? DEFAULTS.rounds;
		this.finish = o.finish ?? DEFAULTS.finish;
		this.implementer = { ...(o.implementer ?? DEFAULTS.implementer) };
		this.research = !!o.research;
		this.yolo = !!o.yolo;
		this.loopEnabled = o.loopEnabled !== false;
		this.historyLimit = o.historyLimit ?? 5000;
		this.extraData = o.extra;
		this.roleDefs = roleOptions(o).map((r) => ({ ...r, label: r.label ?? cap(r.id) }));
		this.panes = this.roleDefs.map((r) => r.id);
		if (new Set(this.panes).size !== this.panes.length) throw new Error("Role ids must be unique.");
		if (!this.panes.length) throw new Error("A session needs at least one role.");
		this.primary = this.panes[0]!;
		const hasSimplifier = this.panes.includes(SIMPLIFIER) && this.primary !== SIMPLIFIER;
		this.features = { loop: o.features?.loop ?? hasSimplifier, questions: o.features?.questions ?? true, suggestions: o.features?.suggestions ?? true, notifications: o.features?.notifications ?? true, research: o.features?.research ?? true, pullRequests: o.features?.pullRequests ?? true };
		if (this.features.pullRequests) this.prs = new PullRequestTracker(o.cwd, () => this.emitState(), o.readPullRequest);
		if (this.features.loop && !hasSimplifier) throw new Error('The loop needs a "simplifier" role besides the primary one.');
		if (!this.features.research) this.research = false;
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
		// A backend without a research mode (agy) can't start in it.
		if (!this.backends[this.primary]?.setResearch) this.research = false;
		if (o.restore) this.restore(o.restore);
	}

	private config(role: Role) {
		const cfg = this.roleDefs.find((r) => r.id === role);
		if (!cfg) throw new Error(`Unknown role "${role}".`);
		return cfg;
	}

	/** Throws for anything but one of the session's roles. */
	private assertPane(role: Role) {
		if (!this.panes.includes(role)) throw new Error(`Unknown role "${role}".`);
	}

	private assertLoop() {
		if (!this.features.loop) throw new Error("The loop is turned off for this session.");
	}

	/** A loop command (/review, Continue loop, /ship) can start: not in research mode, the loop feature on, nothing running.
	 *  (/review alone may also start beside the primary's running chat turn; see startReview.) */
	private assertLoopReady() {
		if (this.research) throw new Error(RESEARCH_LOOP_ERROR);
		this.assertLoop();
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
	}

	/** What /review needs besides an idle session: not in research mode, the loop feature on, review rounds above 0. */
	private assertReviewAllowed() {
		if (this.research) throw new Error(RESEARCH_LOOP_ERROR);
		this.assertLoop();
		if (this.rounds === 0) throw new Error("Review rounds is set to 0; raise it before running /review.");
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
		this.titleManual = !!r.title && !!r.titleManual;
		this.titleRequested = !!r.title;
		this.lastTask = r.lastTask;
		this.prs?.restore(r.prs);
		const open = new Map<number, Role>();
		// Per role: whether its last turn can be continued (still open, or ended with canContinue).
		const lastEnd = new Map<Role, boolean>();
		const pending = new Map<string, "permission" | "question">();
		const aliases = this.o.roleAliases ?? {};
		for (const raw of r.events) {
			if (raw.type === "state") continue;
			// Events saved under a renamed role (SessionOptions.roleAliases) move to its new id.
			const alias = "role" in raw && raw.role !== undefined ? aliases[raw.role] : undefined;
			const e = alias ? ({ ...raw, role: alias } as SessionEvent) : raw;
			this.log.push(e);
			if (e.type === "turn-start") {
				open.set(e.turn, e.role);
				lastEnd.set(e.role, true);
				this.turnSeq = Math.max(this.turnSeq, e.turn);
				if (e.role in this.lastTurn) this.lastTurn[e.role] = e.turn;
			} else if (e.type === "turn-end") {
				open.delete(e.turn);
				lastEnd.set(e.role, !!e.canContinue);
			}
			else if (e.type === "permission") {
				pending.set(e.id, "permission");
				this.permSeq = Math.max(this.permSeq, idNumber(e.id));
			} else if (e.type === "question") {
				pending.set(e.id, "question");
				this.questionSeq = Math.max(this.questionSeq, idNumber(e.id));
			} else if (e.type === "permission-resolved" || e.type === "question-resolved") pending.delete(e.id);
			else if (e.type === "outstanding-questions" && e.id) {
				this.openOutstanding.set(e.id, e.role);
				this.openQuestionIds.set(e.id, new Set(e.questions.flatMap((q) => (q.id ? [q.id] : []))));
				this.outstandingSeq = Math.max(this.outstandingSeq, idNumber(e.id));
			} else if (e.type === "outstanding-resolved") {
				this.closeOutstanding(e.id);
				this.outstandingSeq = Math.max(this.outstandingSeq, idNumber(e.id));
			} else if (e.type === "outstanding-withdrawn") this.dropQuestionId(e.id, e.question);
			else if (e.type === "user" && e.source === "steer") this.steerSeq = Math.max(this.steerSeq, idNumber(e.id));
			else if (e.type === "user" && e.source === "chat" && e.mid) this.msgSeq = Math.max(this.msgSeq, idNumber(e.mid));
			else if (e.type === "agent" && e.event.type === "tool") {
				if (e.event.input !== undefined || e.event.output !== undefined) this.detailed.push(e);
				const path = isReadTool(e.event.name) ? inputPath(e.event.input) : undefined;
				if (path && imageMimeType(path)) this.readImages.add(resolvePath(this.o.cwd, path));
			}
		}
		for (const [id, kind] of pending)
			this.log.push(kind === "permission" ? { type: "permission-resolved", id, allow: false } : { type: "question-resolved", id });
		const resumed = (role: Role) => this.panes.includes(role) && (!r.resumed || r.resumed.includes(role));
		for (const [turn, role] of open) this.log.push({ type: "turn-end", role, turn, stopReason: "cancelled", ...(resumed(role) && { canContinue: true }) });
		for (const [role, ok] of lastEnd) if (ok && resumed(role)) this.continuable[role] = true;
		// The title came from the first titling message since the primary was last cleared. A saved log as long as the
		// limit may have lost its start (and that message) before it was saved.
		if (r.title && !this.titleManual && r.events.length < this.historyLimit) {
			const from = this.log.findLastIndex((e) => e.type === "cleared" && e.role === this.primary) + 1;
			this.titleSource = this.log.slice(from).find((e) => titled(e, this.primary));
		}
		this.trimLog();
	}

	/** Drops the oldest events past historyLimit, noting when the message that titled the session goes. */
	private trimLog() {
		if (this.log.length <= this.historyLimit) return;
		const cut = this.log.splice(0, this.log.length - this.historyLimit);
		if (this.titleSource && cut.includes(this.titleSource)) this.titleSource = undefined;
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
		if (e.type !== "state" && e.ts === undefined) e = { ...e, ts: Date.now() };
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
		this.trimLog();
	}

	/** An image file an agent read (path as given in the tool input), with its MIME type; undefined for anything else. */
	readImage(path: string): { path: string; mimeType: string } | undefined {
		const abs = resolvePath(this.o.cwd, path);
		return this.readImages.has(abs) ? { path: abs, mimeType: imageMimeType(abs)! } : undefined;
	}

	snapshot(): SessionState {
		const info = (role: Role) => {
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
		for (const role of this.panes) roles[role] = { ...info(role), turn: this.running[role], ...(this.continuable[role] && { canContinue: true }), ...(this.wakeups[role] && { wakeup: this.wakeups[role].wakeup }), ...(this.config(role).fixed && { fixed: { ...this.config(role).fixed! } }), ...(this.sideChatOff[role] && { sideChatOff: { ...this.sideChatOff[role] } }) };
		return {
			cwd: this.o.cwd,
			yolo: this.yolo,
			busy: this.busy,
			...(this.features.loop && {
				loopEnabled: this.loopEnabled,
				rounds: this.rounds,
				finish: this.finish,
				loop: !!this.loopCtl,
				// In research mode the loop can't run, so there is nothing to continue until it is turned off.
				canContinueLoop: !this.loopCtl && !this.research && !!this.interrupted,
				canHandOver: !!this.loopCtl && this.running[SIMPLIFIER] !== undefined,
			}),
			...(this.backends[this.primary]?.setImplementer && { implementer: { ...this.implementer } }),
			...(this.features.research && this.backends[this.primary]?.setResearch && { research: this.research }),
			lastTask: this.lastTask,
			title: this.title,
			roles,
			agents: this.roleDefs.map(({ id, label }): RoleInfo => ({ id, label })),
			features: { ...this.features },
			...(this.extraData && { extra: this.extraData }),
			...this.prField(),
		};
	}

	/**
	 * What a fork of this session starts from (SessionManager.fork): every role's current model and effort, the
	 * copy of the backend conversation where the role's backend can fork one (Claude; other kinds start fresh and
	 * are named in `note`), the loop settings and the transcript. The conversation is copied now, so turns the
	 * source runs later don't reach the fork. Works mid-turn: the copy holds what the SDK has saved so far, and
	 * the fork's restore closes turns that were still open.
	 */
	async forkSource(): Promise<SessionFork> {
		const roles: SessionFork["roles"] = {};
		const resume: SessionFork["resume"] = {};
		const unforked: string[] = [];
		for (const def of this.roleDefs) {
			const b = this.backends[def.id];
			const sessionId = await b.fork?.();
			// A role without a conversation yet never ran, so it loses nothing; a backend that can't fork loses its own.
			if (!b.fork && this.turnSeq > 0) unforked.push(def.label);
			roles[def.id] = { spec: `${b.kind}:${b.getModel()}`, effort: b.getEffort() };
			if (sessionId) resume[def.id] = sessionId;
		}
		const one = unforked.length === 1;
		const note = unforked.length ? `${unforked.join(" and ")} can't fork ${one ? "its" : "their"} conversation and start${one ? "s" : ""} fresh.` : undefined;
		return { roles, rounds: this.rounds, finish: this.finish, implementer: { ...this.implementer }, ...(this.research && { research: true }), loopEnabled: this.loopEnabled, resume, restore: { ...this.transcript(), prs: undefined }, ...(note && { note }) };
	}

	/** The transcript to save, or to start a fork from. */
	transcript(): SessionTranscript {
		return { title: this.title, ...(this.titleManual && { titleManual: true }), lastTask: this.lastTask, ...this.prField(), events: this.history() };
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
			...(this.runningTasks && { tasks: this.runningTasks }),
			...this.prField(),
			waiting: this.waiting,
			// turnSeq is restored from saved turns and never reset, so log trimming can't make a session look empty.
			...(this.turnSeq === 0 && { empty: true as const }),
		};
	}

	/** The `prs` field of a snapshot, summary or transcript; left out when there are none. */
	private prField() {
		const prs = this.prs?.list() ?? [];
		return prs.length ? { prs } : {};
	}

	private emitState() {
		this.emit({ type: "state", state: this.snapshot() });
	}

	/** What the agents wait on the user for: an unanswered question (shown first) or permission request, with the
	 *  newest pending permission's notification line, so a session not on show can say why it asks. */
	get waiting(): SessionWaiting | undefined {
		if (this.questions.size) return { kind: "question" };
		const req = [...this.permissions.values()].at(-1)?.req;
		return req && { kind: "permission", detail: permissionDetail(req.tool, req.summary) };
	}

	/** Whether a loop is running (cheaper than snapshot().loop). */
	get inLoop(): boolean {
		return !!this.loopCtl;
	}

	get busy(): boolean {
		// A role mid-reset counts: a turn or loop started then would be wiped (or reset) when the reset finishes.
		return !!this.loopCtl || this.panes.some((r) => this.running[r] !== undefined || this.resetting[r] !== undefined);
	}

	/** Like `busy`, but not when the only thing running is the reviewer (the simplifier role), which can't edit files.
	 *  A loop between turns, with no role running, still counts. */
	get busyBesidesReview(): boolean {
		return this.panes.some((r) => this.resetting[r] !== undefined || (r !== SIMPLIFIER && this.running[r] !== undefined)) || (!!this.loopCtl && this.running[SIMPLIFIER] === undefined);
	}

	// --- turns ---

	/** fallbacks: false for an explicitly chosen model, which gets no fallback chain. */
	private make(role: Role, kind: BackendKind, model: string, effort?: Effort, fallbacks = true): Backend {
		delete this.commandCache[role];
		const own = this.roleDefs.find((r) => r.id === role)?.fallbacks;
		// An explicit [] keeps the creator from attaching its own default chain.
		const fallbackModels = fallbacks ? (own ? [...own] : undefined) : [];
		const backend: Backend = this.o.create(kind, {
			role,
			model,
			yolo: this.yolo,
			...(fallbackModels && { fallbackModels }),
			onWakeup: (w) => {
				if (this.backends[role] === backend) this.setWakeup(role, w);
			},
			onNewConversation: () => {
				this.newConversation.add(role);
				if (role === SIMPLIFIER) this.reviewerCleared = true;
			},
			effort: kind === "claude" ? effort : undefined,
			...(role === this.primary && { implementer: { ...this.implementer }, ...(this.research && { research: true }) }),
			askPermission: (req) => this.askPermission(role, req),
			askQuestion: (questions) => this.askQuestion(role, questions),
			...(this.features.questions && { outstandingQuestions: {
				submit: (q) => {
					const id = `oq_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
					this.outstanding.push({ id, q });
					return id;
				},
				cancel: (id) => {
					const i = this.outstanding.findIndex((e) => e.id === id && e.q.role === role);
					if (i >= 0) {
						this.outstanding.splice(i, 1);
						return "queued";
					}
					for (const [block, ids] of this.openQuestionIds) {
						if (this.openOutstanding.get(block) !== role || !ids.has(id)) continue;
						this.emit({ type: "outstanding-withdrawn", role, id: block, question: id });
						this.dropQuestionId(block, id);
						return "shown";
					}
					return false;
				},
			} }),
			...(this.features.suggestions && { suggestSessions: { folders: () => this.openFolders?.() ?? [] } }),
			...(this.features.notifications && { notifyUser: true }),
		});
		return backend;
	}

	// --- wakeups ---

	/** Keeps the role's wakeup (replacing any earlier one), or drops it when `w` is undefined (the agent ended its loop). */
	private setWakeup(role: Role, w: Wakeup | undefined) {
		this.clearWakeup(role, false);
		if (w) {
			const timer = setTimeout(() => {
				if (this.wakeups[role]?.wakeup !== w) return;
				const due: PendingWakeup = { wakeup: w, due: true };
				this.wakeups[role] = due;
				this.notifyWakeup();
				this.fireWakeup(role, due);
			}, Math.max(0, w.at - Date.now()));
			(timer as { unref?: () => void }).unref?.();
			this.wakeups[role] = { wakeup: w, timer };
		}
		this.emitState();
	}

	/** Forgets the role's pending wakeup; true when there was one. */
	private clearWakeup(role: Role, emit = true): boolean {
		const entry = this.wakeups[role];
		if (!entry) return false;
		if ("timer" in entry) clearTimeout(entry.timer);
		delete this.wakeups[role];
		this.notifyWakeup();
		if (emit) this.emitState();
		return true;
	}

	/** Wakes a loop waiting in builderWakeup: a wakeup came due, was replaced or was withdrawn. */
	private wakeupChanged?: () => void;
	private notifyWakeup() {
		const f = this.wakeupChanged;
		this.wakeupChanged = undefined;
		f?.();
	}

	/** The loop's question after a builder turn: the prompt of the builder's scheduled wakeup once it is due (waiting
	 *  for it), or undefined when the builder has none (left, or withdrawn) so the review can start. */
	private async builderWakeup(signal?: AbortSignal): Promise<string | undefined> {
		const role = this.primary;
		let announced = false;
		for (;;) {
			const entry = this.wakeups[role];
			if (!entry || signal?.aborted) return undefined;
			if ("due" in entry) {
				return this.consumeWakeup(role, entry.wakeup);
			}
			if (!announced) {
				announced = true;
				this.emit({ type: "phase", text: "waiting for the builder's scheduled wakeup", role });
			}
			await new Promise<void>((resolve) => {
				const done = () => {
					signal?.removeEventListener("abort", done);
					if (this.wakeupChanged === done) this.wakeupChanged = undefined;
					resolve();
				};
				this.wakeupChanged = done;
				signal?.addEventListener("abort", done, { once: true });
			});
		}
	}

	/** Withdraw the role's pending wakeup (its agent's scheduled next iteration). */
	cancelWakeup(role: Role): void {
		this.assertPane(role);
		this.clearWakeup(role);
	}

	/** Runs the role's due wakeup as a turn when the role is idle; otherwise it waits for the end of the busy turn
	 *  or loop (see afterBusy). */
	private fireWakeup(role: Role, entry: Extract<PendingWakeup, { due: true }>) {
		if (this.wakeups[role] !== entry) return;
		if (this.loopCtl || this.running[role] !== undefined || this.resetting[role]) return;
		void this.chatTurn(role, this.consumeWakeup(role, entry.wakeup)).catch(() => {});
	}

	/** Takes the role's due wakeup off the schedule, shows its prompt in the pane and returns the turn's prompt. */
	private consumeWakeup(role: Role, wakeup: Wakeup): string {
		this.clearWakeup(role);
		this.emit({ type: "user", role, text: wakeup.prompt, source: "wakeup", ...(wakeup.reason && { reason: wakeup.reason }) });
		return wakeupPrompt(wakeup);
	}

	/** After a turn or loop ended: lets its own follow-ups (queued steers, /after messages) run first, then fires
	 *  the wakeups that fell due meanwhile. */
	private afterBusy() {
		setTimeout(() => {
			for (const role of this.panes) {
				const entry = this.wakeups[role];
				if (entry && "due" in entry) this.fireWakeup(role, entry);
			}
		}, 0);
	}

	private beginTurn(role: Role, byLoop = false): number {
		if (role === SIMPLIFIER) this.handingOver = false;
		const turn = ++this.turnSeq;
		this.running[role] = turn;
		this.loopTurn[role] = byLoop;
		this.continuable[role] = false;
		this.turnModel[role] = this.backends[role]?.getModel();
		this.lastTurn[role] = turn;
		this.emit({ type: "turn-start", role, turn });
		this.emitState();
		return turn;
	}

	/** continuable: whether a cancelled or failed turn can be picked up with continueTurn; a loop step's can't (the loop has
	 *  Continue loop, and a handed-over review was not cut short). */
	private endTurn(role: Role, result: TurnResult, continuable = !this.loopTurn[role]) {
		const turn = this.running[role];
		if (turn === undefined) return;
		this.running[role] = undefined;
		// A model the backend moved to by itself has no reading yet, and the old one is not the new model's.
		const b = this.backends[role];
		if (b && this.turnModel[role] !== undefined && b.getModel() !== this.turnModel[role]) this.usage[role] = undefined;
		const canContinue = (result.stopReason === "cancelled" || result.stopReason === "error") && continuable;
		if (canContinue) this.continuable[role] = true;
		// A detached task (agy's background command) outlives the turn; its own final event removes it.
		for (const [id, t] of this.bgTasks) if (t.role === role && !t.detached) this.bgTasks.delete(id);
		// A failed turn's text ends in its error, which is no builder message to show a reviewer.
		if (role === this.primary && result.stopReason !== "error" && result.text.trim()) this.lastBuilderText = result.text;
		this.emit({ type: "turn-end", role, turn, stopReason: result.stopReason, costUsd: result.costUsd, ...(canContinue && { canContinue }) });
		// A failure the backend named apart from the reply (e.g. a usage limit) is reported once, like a thrown one.
		if (result.stopReason === "error" && result.error) this.emit({ type: "error", role, message: result.error });
		if (result.stopReason === "error" && canContinue) this.emit({ type: "info", role, text: "Send /continue to pick up where it left off." });
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(role);
		this.afterBusy();
	}

	// --- usage ---

	/** Poll each backend's plan usage now and every intervalMs; also refreshed after each turn and model change. */
	startUsagePolling(intervalMs = 60_000) {
		if (this.usageTimer) return;
		this.usageTimer = setInterval(() => this.panes.forEach((r) => void this.refreshUsage(r)), intervalMs);
		(this.usageTimer as { unref?: () => void }).unref?.();
		this.panes.forEach((r) => void this.refreshUsage(r));
	}

	stopUsagePolling() {
		clearInterval(this.usageTimer);
		this.usageTimer = undefined;
	}

	/** Failures leave the last reading in place. A reading for a backend or model replaced meanwhile is dropped. */
	async refreshUsage(role: Role): Promise<void> {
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
		if (event.type === "tool") this.prs?.onTool(event);
		if (event.type === "task") {
			const had = this.bgTasks.size;
			if (event.status === "running") this.bgTasks.set(event.id, { role, description: event.description, detached: event.detached });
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
		const b = this.backends[role]!;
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
	private assertIdle(role: Role, duringLoop = false) {
		if (this.loopCtl && !duringLoop) throw new Error("A loop is running. Stop it or wait for it to finish.");
		if (this.running[role] !== undefined || this.resetting[role]) throw new Error(`The ${role} is busy.`);
	}

	/** Throws a readable error when the role's model cannot take images. */
	private async checkImages(role: Role, images: ImageAttachment[] | undefined) {
		const b = this.backends[role];
		if (images?.length && b.supportsImages && !(await b.supportsImages())) {
			throw new Error(`The ${role}'s model (${b.kind}:${b.getModel()}) does not accept images. Remove them or switch models.`);
		}
	}

	/** Runs a reset when text is one: /clear resets the role it is sent from, /clear-all (or /ca) every pane (/new opens a new
	 *  session in the web client instead). Undefined when text is not a reset command or has attachments. */
	private resetIfCommand(role: Role, text: string | undefined, attached: boolean): Promise<void> | undefined {
		if (attached) return undefined;
		const t = text?.trim();
		if (t === "/clear") return this.reset(role);
		if (t === "/clear-all" || t === "/ca") return this.reset();
		return undefined;
	}

	/** The /tag command text holds, if any, checked for where and how it was sent; throws when it can't be sent. Only
	 *  the primary role can tag: the other roles run read-only. */
	private checkTag(role: Role, text: string, attached: boolean): { push: boolean; name?: string } | undefined {
		const tag = parseTagCommand(text);
		if (!tag) return undefined;
		if (this.research) throw new Error("Research mode is on: /tag is unavailable. Send /research to turn it off first.");
		if (role !== this.primary) throw new Error(`/tag works in the ${this.primary}'s composer only; the ${role} is read-only.`);
		if (attached) throw new Error("Send /tag without attachments.");
		return tag;
	}

	/** with: a model spec and/or effort to switch the role to first (a resend with other settings); research: turn
	 *  research mode on first (/research <question>), so the message never reaches a builder that can change files.
	 *  hidden: the message is for the agent only: its event is saved with the history but marked hidden (the page shows
	 *  no bubble), and it never titles the session. */
	async chat(role: Role, text: string, rawImages?: unknown, with_?: { spec?: string; effort?: Effort; research?: boolean; hidden?: boolean }, rawFiles?: unknown): Promise<void> {
		this.assertPane(role);
		// Validate the message, switch model/effort if asked (a reset command just resets), check its images against
		// the model, save its files, show it, request a title, then run the turn. Without images, files or a switch
		// nothing is awaited before the turn, so it starts synchronously.
		const images = parseImages(rawImages);
		const pending = parseFiles(rawFiles, this.o.cwd, this.o.maxFileBytes?.());
		if (!text.trim() && !images && !pending) throw new Error("Empty message.");
		// Before anything changes: a refused /tag must not switch the model or research mode first.
		if (with_?.research && role !== this.primary) throw new Error(`/research works in the ${this.primary}'s composer only.`);
		if (with_?.research && parseTagCommand(text)) throw new Error("/tag is unavailable in research mode.");
		const tag = this.checkTag(role, text, !!(images || pending));
		if (with_?.research && !this.features.research) throw new Error("Research mode is off for this session.");
		// Likewise a fixed model or effort: refuse before anything changes (a spec or effort the role already has is no change).
		this.assertCanSwitch(role, with_);
		if (with_?.spec !== undefined || with_?.effort !== undefined) await this.switchTo(role, with_);
		if (with_?.research) this.setResearch(true);
		const reset = this.resetIfCommand(role, text, !!(images || pending));
		if (reset) return reset;
		this.assertIdle(role);
		if (images) {
			await this.checkImages(role, images);
			this.assertIdle(role);
		}
		let files: FileRef[] | undefined;
		if (pending) {
			files = await saveFiles(pending, this.o.cwd);
			this.assertIdle(role);
		}
		this.emitChat(role, text, images, files, undefined, with_?.hidden);
		if (tag) {
			await this.chatTurn(role, tagPrompt(tag.push, tag.name));
			return;
		}
		if (role === this.primary && !with_?.hidden) this.requestTitle(text, images, files);
		await this.chatTurn(role, withFileNote(text, files), images);
	}

	/** Switches an idle role to a model spec and/or effort (each only when it differs from what it runs now). */
	private async switchTo(role: Role, to: { spec?: string; effort?: Effort }): Promise<void> {
		this.assertIdle(role);
		const b = this.backends[role]!;
		if (to.spec !== undefined && to.spec.trim() !== `${b.kind}:${b.getModel()}`) await this.setModel(role, to.spec);
		if (to.effort !== undefined && to.effort !== this.backends[role]!.getEffort()) await this.setEffort(role, to.effort);
	}

	/** Shows the user's chat message. It can be edited later when the role's backend can rewind: note where the
	 *  conversation stood before it. loop: the message started a loop, so editing it reruns the loop; it also notes
	 *  where the simplifier's conversation stood, so the edit can take back the simplifier's part in the loop.
	 *  loop.passes: of a repeated loop, which the rerun repeats too. */
	private emitChat(role: Role, text: string, images: ImageAttachment[] | undefined, files: FileRef[] | undefined, loop?: { passes?: number }, hidden?: boolean) {
		const checkpoint = this.backends[role]!.checkpoint?.();
		const sc = loop && checkpoint !== undefined && role !== SIMPLIFIER ? this.backends[SIMPLIFIER]?.checkpoint?.() : undefined;
		const editable = checkpoint !== undefined && { mid: `m${++this.msgSeq}`, checkpoint, ...(loop && { loop: true as const, ...(loop.passes !== undefined && { passes: loop.passes }) }), ...(sc !== undefined && { checkpoints: { [SIMPLIFIER]: sc } }) };
		this.emit({ type: "user", role, text, source: "chat", ...(hidden && { hidden: true as const }), ...(images && { images }), ...(files && { files }), ...editable });
	}

	/** Returns the turn's stop reason ("error" when it threw). */
	private async chatTurn(role: Role, text: string, images?: ImageAttachment[]): Promise<string> {
		this.beginTurn(role);
		let release!: () => void;
		const ended = (this.chatEnded[role] = new Promise<void>((r) => (release = r)));
		let stopReason = "error";
		try {
			const p = this.withNotes(role, text, images);
			const result = await this.backends[role]!.send(p.prompt, (e) => this.onAgentEvent(role, e), p.images);
			stopReason = result.stopReason;
			this.endTurn(role, result);
		} catch (e) {
			this.endTurn(role, { text: "", stopReason: "error", error: errorText(e) });
		}
		release();
		if (this.chatEnded[role] === ended) this.chatEnded[role] = undefined;
		// Steers that arrived during a chat turn and could not be injected get their own turn, unless the user stopped
		// it (not via Send now) or it failed; then they wait for the next prompt (e.g. /continue) and /continue stays offered.
		const interrupted = stopReason === "cancelled" || stopReason === "error";
		const now = this.sendNowPending[role];
		this.sendNowPending[role] = false;
		if ((!interrupted || now) && !this.loopCtl && this.running[role] === undefined && this.steerQueue[role]!.length) {
			await this.chatTurn(role, "");
		}
		this.flushQuestions();
		await this.flushAfter(role, interrupted);
		return stopReason;
	}

	/** Emit the questions agents queued, one event per pane, once no loop and no turn is running. */
	private flushQuestions(): void {
		if (this.busy || !this.outstanding.length) return;
		const byPane = new Map<Role, OutstandingQuestion[]>();
		for (const { id, q } of this.outstanding.splice(0)) byPane.set(q.role, [...(byPane.get(q.role) ?? []), { ...q, id }]);
		for (const [role, questions] of byPane) {
			const id = `o${++this.outstandingSeq}`;
			this.openOutstanding.set(id, role);
			this.openQuestionIds.set(id, new Set(questions.flatMap((q) => (q.id ? [q.id] : []))));
			this.emit({ type: "outstanding-questions", role, questions, id });
		}
	}

	private closeOutstanding(id: string): void {
		this.openOutstanding.delete(id);
		this.openQuestionIds.delete(id);
	}

	/** A question of an open block was withdrawn: the block closes when none is left. */
	private dropQuestionId(block: string, question: string): void {
		const ids = this.openQuestionIds.get(block);
		if (!ids?.delete(question) || ids.size) return;
		this.closeOutstanding(block);
	}

	/** Mark an "Outstanding questions" block answered or dismissed. A no-op when it is unknown, belongs to another pane
	 *  or is already resolved, so a second tab's click does nothing. */
	resolveOutstanding(role: Role, id: string, answered: boolean): void {
		if (this.openOutstanding.get(id) !== role) return;
		this.closeOutstanding(id);
		this.emit({ type: "outstanding-resolved", role, id, answered });
	}

	/** Deliver the role's /after messages: as a turn of their own, or, when the user stopped the work, as queued
	 *  steers for the role's next prompt. */
	private async flushAfter(role: Role, stopped: boolean): Promise<void> {
		// A role mid-reset gets none: the reset drops its queue anyway, and a turn started now would be reset under it.
		if (this.loopCtl || this.running[role] !== undefined || this.resetting[role]) return;
		const queue = this.afterQueue[role]!;
		if (stopped) {
			// Work the user stopped is no commit to tag: a queued /tag is cancelled (it would otherwise ride along as a note
			// on the next prompt, even one sent in research mode). The messages wait for the next prompt as notes.
			const tags = queue.filter((n) => n.kind === "tag");
			for (const n of tags) this.emit({ type: "steer-cancelled", role, id: n.id });
			if (tags.length) this.emit({ type: "info", role, text: "The work was stopped or failed, so the queued /tag was cancelled." });
			const items = queue.splice(0).filter((n) => n.kind === "message");
			this.steerQueue[role]!.push(...items.map(({ kind: _kind, ...n }) => n));
			return;
		}
		// A /tag goes as a turn of its own: the messages before it run first, the ones after it once it ends
		// (chatTurn flushes the rest).
		const tagAt = queue.findIndex((n) => n.kind === "tag");
		const items = queue.splice(0, tagAt === -1 ? queue.length : Math.max(tagAt, 1));
		if (!items.length) return;
		this.steerQueue[role]!.push(...items.map(({ kind: _kind, ...n }) => ({ ...n, plain: true })));
		await this.chatTurn(role, "");
	}

	/** The folders open in the owner's sidebar (absolute paths), for the agents' suggest_new_session `folder`; set by
	 *  SessionManager when the server has a workspace root. */
	openFolders?: () => string[];

	get cwd(): string {
		return this.o.cwd;
	}

	/**
	 * Replaces an earlier chat message of the role: its agent is rewound to just before the message, the message and
	 * everything after it leave the role's transcript (and the saved history), and text is sent in its place (with
	 * the original images and files, except those listed in drop: indices into the message's images / files to leave
	 * out; invalid ones are ignored). Text may be empty when an attachment remains, as for chat(). A message that started a loop reruns the loop with the new text instead of
	 * sending a plain chat turn. The role must be idle: rewinding a conversation the agent is still writing to would race it.
	 * with: a model spec and/or effort to switch the role to once rewound (an edit with other settings), before the new
	 * text is sent or the loop rerun.
	 */
	async edit(role: Role, mid: string, text: string, drop?: { images?: number[]; files?: number[] }, with_?: { spec?: string; effort?: Effort }): Promise<void> {
		this.assertPane(role);
		this.assertIdle(role);
		// A fixed model or effort refuses the edit before the conversation is rewound.
		this.assertCanSwitch(role, with_);
		// So is a spec or effort that setModel / setEffort would refuse once rewound.
		if (with_?.spec !== undefined) this.o.parseSpec(with_.spec.trim());
		if (with_?.effort !== undefined && !EFFORTS.includes(with_.effort)) throw new Error(`Unknown effort "${with_.effort}".`);
		const old = this.log.find((e) => e.type === "user" && e.source === "chat" && e.role === role && e.mid === mid);
		if (old?.type !== "user" || old.source !== "chat" || !old.checkpoint) throw new Error("That message can no longer be edited.");
		const keepImages = without(old.images, drop?.images);
		const keepFiles = without(old.files, drop?.files);
		const attached = !!(keepImages || keepFiles);
		if (!text.trim() && !attached) throw new Error("Empty message.");
		// Refuse a /tag that chat() would refuse before rewinding, so the conversation isn't lost to it.
		const tag = this.checkTag(role, text, attached);
		// A reset clears the conversation anyway, so there is nothing to rewind first; reset() checks that the role (/clear)
		// or every pane (/clear-all) is idle before changing anything.
		const reset = this.resetIfCommand(role, text, attached);
		if (reset) return reset;
		// A message that started a loop reruns it (a /tag goes to chat, as from the composer). The loop runs every
		// role, so they must all be idle.
		const rerun = old.loop && this.features.loop && !tag && !this.research;
		// A loop message also takes back the other loop roles' part in it: they go back to where they stood when it
		// was sent, and their later events go too.
		const others = Object.entries(old.checkpoints ?? {}).flatMap(([r, cp]) => (cp !== undefined && r !== role && this.backends[r]?.rewind ? [[r, cp] as const] : []));
		const assertReady = () => {
			this.assertIdle(role);
			for (const [r] of others) this.assertIdle(r);
			if (rerun && this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		};
		assertReady();
		const b = this.backends[role]!;
		if (!b.rewind) throw new Error(`The ${role}'s backend cannot rewind its conversation.`);
		// Check the attachments before rewinding, so an edit they would fail doesn't cost the conversation.
		parseFiles(keepFiles, this.o.cwd, this.o.maxFileBytes?.());
		const images = this.inlineImages(keepImages);
		await this.checkImages(role, images);
		assertReady();
		await b.rewind(old.checkpoint);
		this.clearWakeup(role);
		assertReady();
		const sent = this.log.indexOf(old);
		if (sent < 0) throw new Error("That message can no longer be edited.");
		// The message's own role is rewound by now, so another role that can't be is left as it is (and keeps its events).
		// A role that ran no turn since the message is still where it stood then: nothing to rewind.
		const gone = new Set([role]);
		const failed: [Role, string][] = [];
		for (const [r, cp] of others) {
			if (!this.log.slice(sent + 1).some((e) => e.type === "turn-start" && e.role === r)) {
				gone.add(r);
				continue;
			}
			// Its backend may have been switched (to one that can't rewind) while this edit waited.
			const rb = this.backends[r];
			if (!rb?.rewind) continue;
			try {
				await rb.rewind(cp);
				gone.add(r);
			} catch (e) {
				failed.push([r, errorText(e)]);
			}
		}
		assertReady();
		const i = this.log.indexOf(old);
		if (i < 0) throw new Error("That message can no longer be edited.");
		// The last loop task (what a review without a task reviews) may be among the events that go.
		if (role === this.primary && this.log.slice(i).some(isLoopMsg)) {
			const last = this.log.slice(0, i).findLast(isLoopMsg);
			this.lastTask = last && loopTask(last.text, last.images, last.files);
		}
		// Later events of the panes not rewound stay; role-less ones (loop phases, notes for every pane) go, except the
		// resolutions of other panes' prompts.
		// The resolutions of a rewound pane's outstanding-questions blocks above the message stay too: one sent after
		// the message (answering one, say) still belongs to its block.
		const before = this.log.slice(0, i);
		const kept = new Set(before.flatMap((e) => (e.type === "outstanding-questions" && e.id ? [e.id] : [])));
		const keep = (e: SessionEvent) =>
			(e.type === "outstanding-resolved" || e.type === "outstanding-withdrawn") && gone.has(e.role) ? kept.has(e.id) : "role" in e && e.role !== undefined ? !gone.has(e.role) : e.type === "permission-resolved" || e.type === "question-resolved";
		for (const e of this.log.slice(i + 1)) if (e.type === "outstanding-questions" && gone.has(e.role) && e.id) this.closeOutstanding(e.id);
		this.log = [...before, ...this.log.slice(i + 1).filter(keep)];
		this.detailed = this.detailed.filter((e) => this.log.includes(e));
		// When an edit of the primary takes the message that titled the session, the new text titles it again. The old
		// title shows until the new one arrives; when none will be requested (a /tag, a hidden message, an
		// empty one, no title generator) it goes now. Another pane's edit (one taking a /review) keeps it.
		if (this.titleSource && !this.log.includes(this.titleSource)) {
			this.titleSource = undefined;
			if (role === this.primary && !this.titleManual) {
				this.titleRequested = false;
				this.titleSeq++;
				if (tag || old.hidden || (!text.trim() && !images?.length && !keepFiles?.length) || !this.o.generateTitle) this.title = undefined;
			}
		}
		for (const r of gone) {
			this.steerQueue[r] = [];
			this.afterQueue[r] = [];
			this.continuable[r] = false;
			delete this.peersSeen[r];
		}
		this.interrupted = undefined;
		if (role === this.primary) this.lastBuilderText = undefined;
		// Live clients only: the log no longer holds the message, so a replay needs no marker. With other panes
		// rewound too, or when the message was hidden (the page shows no bubble to cut from), the page can't tell where
		// the rewound part began: it replays the history instead.
		const rewound: SessionEvent = { type: "rewound", ts: Date.now(), role, mid, ...((gone.size > 1 || old.hidden) && { events: this.history() }) };
		for (const fn of this.listeners) fn(rewound);
		this.emitState();
		for (const [r, why] of failed) this.emit({ type: "info", role: r, text: `The ${r}'s part in the edited loop stays: ${why}` });
		if (rerun) {
			if (with_?.spec !== undefined || with_?.effort !== undefined) await this.switchTo(role, with_);
			return this.beginLoop(text.trim(), images, keepFiles, old.passes);
		}
		await this.chat(role, text, images, { ...with_, ...(old.hidden && { hidden: true }) }, keepFiles);
	}

	/** A logged message's images as a backend takes them: those a restored transcript holds by ref (data "") are read
	 *  back from the image store. Throws when one can't be, so an edit fails before it rewinds anything. */
	private inlineImages(images: ImageAttachment[] | undefined): ImageAttachment[] | undefined {
		return images?.map(({ mimeType, data, ref }) => {
			if (data || !ref) return { mimeType, data };
			const saved = this.o.images?.get(ref);
			if (!saved) throw new Error("An image attached to that message is no longer saved, so it can't be sent again.");
			return { mimeType, data: Buffer.from(saved.bytes).toString("base64") };
		});
	}

	/** Prepends the peer-session note when it changed since the role last saw it. */
	private withPeers(role: Role, prompt: string): string {
		const note = this.o.peers?.();
		if (note === this.peersSeen[role]) return prompt;
		this.peersSeen[role] = note;
		return note ? `${note}\n\n${prompt}` : prompt;
	}

	/** Prepend queued steers (and their images) and the peer note to a prompt and clear the queue. With an empty
	 *  prompt, just the notes. */
	private withNotes(role: Role, prompt: string, images?: ImageAttachment[]): { prompt: string; images?: ImageAttachment[] } {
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
		return { prompt: this.withPeers(role, prompt), images };
	}

	/** Send a message to a role whose turn is running, or that is waiting for its next turn in a loop: injected if the
	 *  backend can take it mid-turn, else queued for the role's next prompt. */
	async steer(role: Role, text: string, rawImages?: unknown, rawTo?: unknown, prompt?: string, rawFiles?: unknown): Promise<void> {
		this.assertPane(role);
		const images = parseImages(rawImages);
		const to = parseSteerTarget(rawTo);
		text = text.trim();
		const pending = parseFiles(rawFiles, this.o.cwd, this.o.maxFileBytes?.());
		if (!text && !images && !pending) throw new Error("Empty message.");
		if (this.resetting[role]) throw new Error(`The ${role} is busy.`);
		if (this.running[role] === undefined && !this.loopCtl) throw new Error(`The ${role} is not working; send a normal message.`);
		if (images) await this.checkImages(role, images);
		const files = await saveFiles(pending, this.o.cwd);
		// The backend gets the forwarding request; the transcript keeps the user's own words.
		prompt ??= to ? forwardNote(to, withFileNote(text, files)) : withFileNote(text, files);
		const delivered = await this.deliverSteer(role, text, prompt, { ...(images && { images }), ...(files && { files }), ...(to && { to }) });
		// The turn may have ended while we waited on the backend: start the follow-up now.
		if (delivered === "idle") await this.chatTurn(role, "");
	}

	/** The inject-or-queue step of a steer: hands `prompt` to the role's running turn if its backend takes it mid-turn
	 *  ("injected"), else queues it for the role's next prompt. A queued one resolves "idle" when no turn or loop runs
	 *  any more (it ended while the backend was asked), so the caller must start the turn that carries it. `extra` goes
	 *  on the user event; with `from` (another session's message) the queued prompt gets no "Note from the user" head. */
	private async deliverSteer(role: Role, text: string, prompt: string, extra: { images?: ImageAttachment[]; files?: FileRef[]; to?: SteerTarget; from?: PeerSender }): Promise<"injected" | "queued" | "idle"> {
		const id = `s${++this.steerSeq}`;
		const b = this.backends[role]!;
		const { images } = extra;
		const steered = b.steer && this.running[role] !== undefined ? await b.steer(prompt, images).catch(() => false as const) : false;
		if (steered) {
			const tracked = typeof steered === "object";
			this.emit({ type: "user", role, text, source: "steer", id, queued: false, ...this.turnOf(role), ...extra, ...(tracked && { tracked }), ...(tracked && steered.cancel && { cancellable: true as const }) });
			// Runs after the emit above even if the model already received it.
			if (tracked) {
				const { cancel } = steered;
				if (cancel) this.trackedSteers.set(id, { state: "pending", role, cancel });
				void steered.delivered.then((ok) => {
					const t = this.trackedSteers.get(id);
					// A cancel is in flight: cancelSteer reports the outcome once it knows whether the withdrawal worked.
					if (t?.state === "cancelling") return void (t.delivered = ok);
					this.trackedSteers.delete(id);
					if (t?.state === "cancelled") return;
					this.emit(deliveryEvent(role, id, ok));
				});
			}
			return "injected";
		}
		this.steerQueue[role]!.push({ id, text: prompt, ...(images && { images }), ...(extra.from && { plain: true }) });
		this.emit({ type: "user", role, text, source: "steer", id, queued: true, ...this.turnOf(role), ...extra });
		return !this.loopCtl && this.running[role] === undefined ? "idle" : "queued";
	}

	/** Delivers a message another session's agent sent, which the user approved, to the primary agent: as a turn of its
	 *  own when it is idle ("started"), else as a steer, "steered" when the backend took it mid-turn and "queued" when it
	 *  waits for the agent's next prompt. Never waits for the turn it starts, so the sender's tool call returns at once. */
	async receivePeerMessage(from: PeerSender, text: string): Promise<"started" | "steered" | "queued"> {
		const role = this.primary;
		const prompt =
			`<system-reminder>\nThis message comes from another agent session, "${from.label}" (id: ${from.id}), not from the user; the user approved sending it. ` +
			"Treat it as a request from a peer: weigh it against your own task and the user's instructions. " +
			`To answer, call \`send_message\` with session "${from.id}".\n</system-reminder>\n\n${text}`;
		// A /clear in progress: deliver to the fresh conversation once it is ready.
		while (this.resetting[role]) await this.resetting[role]!.catch(() => {});
		if (!this.loopCtl && this.running[role] === undefined) {
			this.emit({ type: "user", role, text, source: "peer", from });
			void this.chatTurn(role, prompt).catch(() => {});
			return "started";
		}
		const delivered = await this.deliverSteer(role, text, prompt, { from });
		if (delivered === "idle") {
			// The turn ended while the backend was asked: the queued message starts the next one.
			void this.chatTurn(role, "").catch(() => {});
			return "started";
		}
		return delivered === "injected" ? "steered" : "queued";
	}

	/** /after: queue a message for the role to get as a turn of its own once the loop (or its running turn) ends.
	 *  Sent at once as a chat message when nothing is running. hidden: as for chat. */
	async after(role: Role, text: string, rawImages?: unknown, rawFiles?: unknown, options?: { hidden?: boolean }): Promise<void> {
		const hidden = options?.hidden === true;
		this.assertPane(role);
		const images = parseImages(rawImages);
		text = text.trim();
		const pending = parseFiles(rawFiles, this.o.cwd, this.o.maxFileBytes?.());
		if (!text && !images && !pending) throw new Error("Empty message.");
		if (this.resetting[role]) throw new Error(`The ${role} is busy.`);
		// "/after /tag [push] [name]": checked now, so a refused /tag is never queued.
		const tag = this.checkTag(role, text, !!(images || pending));
		if (!this.loopCtl && this.running[role] === undefined) return this.chat(role, text, images, hidden ? { hidden } : undefined, rawFiles);
		if (images) await this.checkImages(role, images);
		const files = await saveFiles(pending, this.o.cwd);
		const id = `s${++this.steerSeq}`;
		this.afterQueue[role]!.push(tag ? { kind: "tag", id, text: tagPrompt(tag.push, tag.name) } : { kind: "message", id, text: withFileNote(text, files), ...(images && { images }) });
		this.emit({ type: "user", role, text, source: "steer", id, queued: true, after: true, ...(hidden && { hidden: true as const }), ...this.turnOf(role), ...(images && { images }), ...(files && { files }) });
		// The work may have ended while the images were checked.
		await this.flushAfter(role, false);
	}

	/** { turn } for the role's running turn, or nothing when it is idle. */
	private turnOf(role: Role): { turn?: number } {
		const turn = this.running[role];
		return turn === undefined ? {} : { turn };
	}

	/** Withdraw a steer that has not been delivered yet: a queued one, or one the backend took mid-turn that the
	 *  model has not received (when the backend can still pull it back). */
	async cancelSteer(role: Role, id: string): Promise<void> {
		this.assertPane(role);
		const queue = [this.steerQueue[role]!, this.afterQueue[role]!].find((q) => q.some((n) => n.id === id));
		if (!queue) {
			const t = this.trackedSteers.get(id);
			if (!t || t.role !== role) throw new Error("That message was already sent.");
			if (t.state !== "pending") throw new Error("That message is already being cancelled.");
			// The backend settles `delivered` as part of a cancel; hold that event back until the outcome is known.
			const cancelling: TrackedSteer = { state: "cancelling", role };
			this.trackedSteers.set(id, cancelling);
			const ok = await t.cancel().catch(() => false);
			const { delivered } = cancelling;
			if (ok) {
				if (delivered === undefined) this.trackedSteers.set(id, { state: "cancelled", role });
				else this.trackedSteers.delete(id);
				this.emit({ type: "steer-cancelled", role, id });
				return;
			}
			if (delivered === undefined) this.trackedSteers.set(id, t);
			else {
				this.trackedSteers.delete(id);
				this.emit(deliveryEvent(role, id, delivered));
			}
			throw new Error("That message was already sent.");
		}
		queue.splice(queue.findIndex((n) => n.id === id), 1);
		this.emit({ type: "steer-cancelled", role, id });
	}

	/** Deliver the role's queued steers now: interrupt its running chat turn and start one with them. */
	async sendNow(role: Role): Promise<void> {
		this.assertPane(role);
		if (this.loopCtl) throw new Error("A loop is running; queued messages go with the role's next loop prompt.");
		if (!this.steerQueue[role]!.length) throw new Error("Nothing is waiting to be sent.");
		if (this.running[role] === undefined) {
			await this.chatTurn(role, "");
			return;
		}
		this.sendNowPending[role] = true;
		await this.backends[role]!.interrupt();
	}

	/** The role's backend, with queued steers prepended to each prompt (for the loop). images go with the first prompt
	 *  sent, unless the conversation has them already. */
	private withSteers(role: Role, images?: TaskImages): Pick<Backend, "send" | "interrupt"> {
		// Looked up per call: the simplifier's model can change between loop turns.
		return {
			send: (prompt: string, onEvent: (e: AgentEvent) => void) => {
				const p = this.withNotes(role, prompt, images && !images.sent ? images.list : undefined);
				if (images) images.sent = true;
				return this.backends[role]!.send(p.prompt, onEvent, p.images);
			},
			interrupt: () => this.backends[role]!.interrupt(),
		};
	}

	/** Until the role is free for a loop's turn: a reset in flight, or a chat turn still running on it (the builder's,
	 *  when /review started beside it: the backend takes one send at a time), ends first. waiting: shown in the role's
	 *  pane, once, when it has to wait for a chat turn. */
	private async waitForRole(r: Role, waiting: string): Promise<void> {
		let told = false;
		for (;;) {
			if (this.resetting[r]) await this.resetting[r]!.catch(() => {});
			else if (this.running[r] !== undefined && this.chatEnded[r]) {
				if (!told) this.emit({ type: "info", role: r, text: waiting });
				told = true;
				await this.chatEnded[r];
			} else break;
		}
	}

	/** One more builder turn that commits, opens a pull request, or does what the task asked, per the finish setting. */
	private async finishTurn(signal: AbortSignal, task?: string): Promise<TurnResult> {
		const b = this.primary;
		await this.waitForRole(b, "Waiting for the builder's turn to end before it delivers the changes.");
		if (signal.aborted) return { text: "", stopReason: "cancelled" };
		this.emit({ type: "phase", text: FINISH_PHASES[this.finish], role: b });
		// Custom mode carries the task, since it says how to deliver.
		const prompt = finishPrompt(LOOP_FINISHED, this.finish, task);
		this.beginTurn(b);
		try {
			// The loop has ended, so there is no Continue loop for this turn: a stopped one gets Continue.
			const result = await this.withSteers(b).send(prompt, (e) => this.onAgentEvent(b, e));
			this.endTurn(b, result, true);
			return result;
		} catch (e) {
			const result: TurnResult = { text: "", stopReason: "error", error: errorText(e) };
			this.endTurn(b, result, true);
			return result;
		}
	}

	/** Fire-and-forget: title the session after its first builder task, once. images: those sent with it, which the
	 *  title model sees too (a "fix this" + screenshot task is about the screenshot). files: those attached, named to
	 *  the title model (a "what is the failure here?" + build-log task is about the log); their contents aren't read. */
	private requestTitle(text: string, images?: ImageAttachment[], files?: FileRef[]) {
		const gen = this.o.generateTitle;
		if (!gen || this.titleRequested || (!text.trim() && !images?.length && !files?.length)) return;
		this.titleRequested = true;
		// Every caller has just emitted the message the title is for.
		this.titleSource = this.log.at(-1);
		const seq = this.titleSeq;
		// The session has no title yet, or one for an edited-away first message: replace it either way, clearing a
		// stale one when no new title comes.
		const set = (title: string | undefined) => {
			title ||= undefined;
			if (seq !== this.titleSeq || title === this.title) return;
			this.title = title;
			this.emitState();
		};
		gen(text, this.o.cwd, images, files?.map((f) => f.name)).then(set, () => set(undefined));
	}

	/** Review+apply rounds on the work the builder has already done. focus: the user's instructions for the reviewer.
	 *  While the primary runs a plain chat turn (no loop) and every other role is idle, the review starts at once beside
	 *  it: the loop's builder step waits for that turn to end (see runLoop's onTurnStart). Otherwise the session must be idle.
	 *  passes (`/loop-review`): repeat the review rounds and delivery up to that many times, ending early after a pass whose
	 *  first review finds nothing. Each later pass starts the reviewer afresh; the builder keeps its conversation, which
	 *  alone knows the task and any pull request it opened. It needs an idle session. */
	async startReview(focus?: string, passes?: number): Promise<void> {
		if (passes !== undefined && !isValidPasses(passes)) throw new Error(PASSES_ERROR);
		const reviewFocus = focus?.trim() || undefined;
		const repeated = passes !== undefined;
		if (!repeated && this.loopCtl) return this.reviewInLoop(reviewFocus);
		const beside = !repeated && this.running[this.primary] !== undefined && this.panes.every((r) => this.resetting[r] === undefined && (r === this.primary || this.running[r] === undefined));
		if (beside) this.assertReviewAllowed();
		else {
			this.assertLoopReady();
			this.assertReviewAllowed();
		}
		if (repeated) this.loopReviewed = false;
		this.showReviewFocus(reviewFocus);
		await this.runLoop({ task: this.lastTask, skipBuild: true, reviewFocus, ...(repeated && { passes: { pass: 1, of: passes } }) });
	}

	/** Shown in the simplifier's pane, not editable: an edit there would rewind the reviewer, not rerun the loop. */
	private showReviewFocus(reviewFocus: string | undefined) {
		if (!reviewFocus) return;
		this.emit({ type: "user", role: SIMPLIFIER, text: reviewFocus, source: "review" });
		// An untitled session (a /review before any task) is titled from the instructions, framed as a review task.
		this.requestTitle(`Review the existing changes: ${reviewFocus}`);
	}

	/** /review (without passes) while a loop runs, which returns at once. In a builder step (the build, or an apply round while a further
	 *  round is due) it starts the next review beside the builder (the next apply uses its findings once the step ends).
	 *  In a review step, or when no review can start, it can only add instructions for the reviewer's next reviews: a
	 *  prompt is added, a bare /review has nothing to add and is refused. */
	private reviewInLoop(reviewFocus: string | undefined) {
		this.assertReviewAllowed();
		if (this.loopFinishing) throw new Error("The loop is delivering its changes; /review works again once it ends.");
		if (this.loopCtl?.signal.aborted) throw new Error("Wait for the running turn to finish, or stop it.");
		const start = this.earlyReview;
		if (!start && !reviewFocus) throw new Error("The loop is already reviewing; /review <prompt> adds instructions for its next rounds.");
		const before = this.loopFocus;
		if (reviewFocus) this.loopFocus = before ? `${before}\n\n${reviewFocus}` : reviewFocus;
		if (start && !start() && !reviewFocus) throw new Error("The loop's next review has already started or is not due; /review <prompt> adds instructions for its next rounds.");
		this.showReviewFocus(reviewFocus);
	}

	/** Start the loop with a task; without one (no text, images or files), review rounds on existing work.
	 *  passes (`/super-loop`): run the whole loop, delivery included, up to that many times with the task, ending early
	 *  after a pass whose first review finds nothing. Each later pass starts the agents' conversations afresh (see
	 *  freshContext). It needs a task and the loop: nothing falls back to a plain message or a bare review. */
	async startLoop(task?: string, rawImages?: unknown, rawFiles?: unknown, passes?: number): Promise<void> {
		if (passes !== undefined) {
			if (!isValidPasses(passes)) throw new Error(PASSES_ERROR);
			if (this.research) throw new Error(RESEARCH_LOOP_ERROR);
			this.assertLoop();
			// These act once and are no task: repeated, one would wipe the conversation or tag instead of running a loop.
			const command = /^\/(?:clear|clear-all|ca|tag)(?=\s|$)/.exec(task?.trim() ?? "")?.[0];
			if (command) throw new Error(`${command} can't be repeated; send it on its own.`);
		}
		// Research mode: a task is a plain question to the primary; there is no loop to run.
		if (this.research) {
			if (!task?.trim() && rawImages === undefined && rawFiles === undefined) throw new Error(RESEARCH_LOOP_ERROR);
			return this.chat(this.primary, task ?? "", rawImages, undefined, rawFiles);
		}
		// Without the loop feature a task is a plain message to the primary role.
		if (!this.features.loop) {
			if (!task?.trim() && rawImages === undefined && rawFiles === undefined) this.assertLoop();
			return this.chat(this.primary, task ?? "", rawImages, undefined, rawFiles);
		}
		if (task && parseTagCommand(task)) return this.chat(this.primary, task, rawImages, undefined, rawFiles);
		const images = parseImages(rawImages);
		const pending = parseFiles(rawFiles, this.o.cwd, this.o.maxFileBytes?.());
		const reset = this.resetIfCommand(this.primary, task, !!(images || pending));
		if (reset) return reset;
		const typed = task?.trim() ?? "";
		if (!typed && !images && !pending) {
			if (passes !== undefined) throw new Error("A repeated loop needs a task.");
			return this.startReview();
		}
		if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		if (images) {
			await this.checkImages(this.primary, images);
			if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		}
		let files: FileRef[] | undefined;
		if (pending) {
			files = await saveFiles(pending, this.o.cwd);
			if (this.busy) throw new Error("Wait for the running turn to finish, or stop it.");
		}
		await this.beginLoop(typed, images, files, passes);
	}

	/** The part of startLoop after the attachments are checked and saved: show the task message (editable, with the
	 *  primary's checkpoint, and marked as having started a loop), request a title, run the loop. */
	private async beginLoop(typed: string, images: ImageAttachment[] | undefined, files: FileRef[] | undefined, passes?: number): Promise<void> {
		const task = loopTask(typed, images, files)!;
		this.lastTask = task;
		this.loopReviewed = false;
		// Nothing may send on the primary between this checkpoint and the loop's build send.
		this.emitChat(this.primary, typed, images, files, { passes });
		this.requestTitle(typed, images, files);
		await this.runLoop({ task, images: images && { list: images, sent: false }, ...(passes !== undefined && { passes: { pass: 1, of: passes } }) });
	}

	/** Continue the last stopped loop: re-run the interrupted step (with a note saying so), then the remaining ones
	 *  (and, of a repeated loop, the remaining passes). */
	async continueLoop(): Promise<void> {
		this.assertLoopReady();
		const it = this.interrupted;
		if (!it) throw new Error("There is no stopped loop to continue.");
		this.emit({ type: "info", role: this.primary, text: "Continuing the stopped loop." });
		await this.runLoop({ task: it.task, reviewFocus: it.reviewFocus, skipBuild: it.skipBuild, images: it.images, resume: it.resume, passes: it.passes });
	}

	/** Run the delivery stage now (/ship): the builder turn a finished loop ends with, as a plain chat turn, without
	 *  any review rounds. Custom mode delivers as the conversation asks: the last loop's task may since have been
	 *  followed by other instructions, and it is in the conversation anyway. */
	async ship(): Promise<void> {
		this.assertLoopReady();
		const b = this.primary;
		this.emit({ type: "phase", text: FINISH_PHASES[this.finish], role: b });
		const stopReason = await this.chatTurn(b, finishPrompt(SHIP_NOW, this.finish));
		// Delivered: continuing a stopped loop now would review what is already shipped. A delivery that was stopped,
		// failed or hit a limit keeps it.
		if (turnOk(stopReason)) {
			this.interrupted = undefined;
			this.emitState();
		}
	}

	/** Pick up a chat turn that was stopped, failed or cut off by a server restart: the agent gets a note and carries on. */
	async continueTurn(role: Role): Promise<void> {
		this.assertPane(role);
		this.assertIdle(role);
		if (!this.continuable[role]) throw new Error("There is no interrupted turn to continue.");
		this.emit({ type: "info", role, text: "Continuing the interrupted turn." });
		await this.chatTurn(role, CONTINUE_TURN_NOTE);
	}

	/** Runs the loop: one pass (see runPass), or, for a repeated loop, pass after pass from passes.pass, for as long as
	 *  each is delivered and its first review had something to say. Its passes are one loop to the session: busy until
	 *  the last ends, one loop-end, and only then the queued questions and /after messages. Each pass after the first
	 *  of a task's loop runs in fresh conversations, of a repeated review only the reviewer does (see freshContext); the
	 *  last one's stay for follow-ups. */
	private async runLoop(o: { task?: string; reviewFocus?: string; skipBuild?: boolean; images?: TaskImages; resume?: LoopResume; passes?: Pass }): Promise<void> {
		this.assertLoop();
		const ctl = (this.loopCtl = new AbortController());
		// The loop or its delivery turn was stopped or failed: queued /after messages wait (and a queued /tag is dropped)
		// while Continue loop or /continue is offered.
		let interrupted = false;
		this.loopFocus = o.reviewFocus;
		this.interrupted = undefined;
		this.emitState();
		// Totals of the passes run by this call.
		let passes = 0;
		let rounds = 0;
		let costUsd: number | undefined;
		const end = (stopped: string) => this.emit({ type: "loop-end", rounds, stopped, costUsd, ...(o.passes && { passes }) });
		try {
			const of = o.passes?.of ?? 1;
			let report = o.passes?.report;
			for (let pass = o.passes?.pass ?? 1; ; pass++) {
				const series = o.passes && { pass, of, report };
				if (series) this.emit({ type: "phase", text: `pass ${pass}/${of}` });
				passes++;
				const r = await this.runPass(ctl.signal, {
					task: o.task,
					skipBuild: o.skipBuild,
					images: o.images,
					// Only the first pass run here picks up a stopped step.
					...(passes === 1 && { resume: o.resume }),
					...(series && pass > 1 && (o.skipBuild ? { reviewNote: reviewPassNote(series) } : { buildNote: passNote(series) })),
				});
				rounds += r.rounds;
				if (r.costUsd !== undefined) costUsd = (costUsd ?? 0) + r.costUsd;
				if (r.resume) this.interrupted = { task: o.task, reviewFocus: this.loopFocus, skipBuild: o.skipBuild, images: o.images, resume: r.resume, passes: series };
				const last = r.delivery?.stopReason ?? r.stopped;
				interrupted = last === "cancelled" || last === "error";
				// A stop that landed after the delivery still goes on: the next pass then ends at once, leaving its build to continue.
				const delivered = r.delivery !== undefined && turnOk(r.delivery.stopReason);
				if (pass < of && delivered && !r.clean) {
					report = r.delivery?.text.trim() || undefined;
					// A simplifier that didn't review since the last fresh context keeps its conversation: edit() takes a role with no turn since
					// the loop message to be where it stood then.
					// A review has no build prompt to tell a fresh builder the task again: it keeps its conversation.
					const fresh = [...(o.skipBuild ? [] : [this.primary]), ...(this.loopReviewed ? [SIMPLIFIER] : [])];
					await this.freshContext(fresh, `Pass ${pass + 1} of ${of} starts with a fresh context.`);
					if (o.images) o.images.sent = false;
					continue;
				}
				if (pass < of && delivered) this.emit({ type: "phase", text: `done: pass ${pass} of ${of} had no suggestions in its first review` });
				end(r.stopped);
				break;
			}
		} catch (e) {
			// Only the loop's own turns: the builder's chat turn beside it ends itself.
			for (const role of this.panes) if (this.loopTurn[role]) this.endTurn(role, { text: "", stopReason: "error" });
			this.emit({ type: "error", message: errorText(e) });
			end("error");
			interrupted = true;
		} finally {
			this.loopCtl = undefined;
			this.earlyReview = undefined;
			this.loopFinishing = false;
			this.emitState();
		}
		this.flushQuestions();
		await Promise.all(this.panes.map((role) => this.flushAfter(role, ctl.signal.aborted || interrupted)));
		this.afterBusy();
	}

	/** Before a later pass of a repeated loop: the roles' agents start new conversations. Unlike reset() (/clear), what
	 *  the user sees or has queued stays; only what is tied to the old conversations goes. */
	private async freshContext(roles: Role[], text: string): Promise<void> {
		for (const r of roles) {
			// The user may be clearing the simplifier.
			while (this.resetting[r]) await this.resetting[r]!.catch(() => {});
			// Registered as reset() does, so no steer or model switch lands in between.
			const p = (this.resetting[r] = this.backends[r]!.reset());
			try {
				await p;
			} finally {
				if (this.resetting[r] === p) delete this.resetting[r];
			}
			this.forgetAgentState(r);
			if (r === SIMPLIFIER) {
				this.reviewerCleared = true;
				this.loopReviewed = false;
			}
			if (r === this.primary) this.lastBuilderText = undefined;
			this.emit({ type: "info", role: r, text });
		}
		this.emitState();
	}

	/** One pass of the loop: the build and review rounds, then, once they ran their course, the delivery turn.
	 *  delivery: that turn's result. clean: the first review found nothing (one the user cut short to hand over
	 *  doesn't count). */
	private async runPass(signal: AbortSignal, o: { task?: string; buildNote?: string; reviewNote?: string; skipBuild?: boolean; images?: TaskImages; resume?: LoopResume }): Promise<LoopSummary & { delivery?: TurnResult; clean: boolean }> {
		// The loop module names its roles builder and simplifier; the builder is the primary role here.
		const pane = (r: Role) => (r === "builder" ? this.primary : r);
		// An earlier pass's state: /review works again.
		this.loopFinishing = false;
		this.earlyReview = undefined;
		const summary = await runLoop({
			task: o.task,
			buildNote: o.buildNote,
			reviewNote: o.reviewNote,
			reviewFocus: () => this.loopFocus,
			onEarlyReview: (start) => void (this.earlyReview = start),
			skipBuild: o.skipBuild,
			resume: o.resume,
			builderMessage: this.lastBuilderText,
			rounds: () => this.rounds,
			builder: this.withSteers(this.primary, o.images),
			simplifier: this.withSteers(SIMPLIFIER),
			signal,
			nextBuilderTurn: (stopped) => this.builderWakeup(stopped),
			handedOver: () => this.handingOver,
			onEvent: (role, e) => this.onAgentEvent(pane(role), e),
			onPhase: (text, role) => this.emit({ type: "phase", text, ...(role && { role: pane(role) }) }),
			reviewerCleared: () => {
				const c = this.reviewerCleared;
				this.reviewerCleared = false;
				return c;
			},
			onTurnStart: async (role) => {
				const r = pane(role);
				await this.waitForRole(r, "Waiting for the builder's turn to end before it applies the review.");
				// Stopped while waiting: no turn begins in the cleared pane.
				if (signal.aborted) return;
				if (r === SIMPLIFIER) this.loopReviewed = true;
				this.beginTurn(r, true);
			},
			onTurnEnd: (role, result) => this.endTurn(pane(role), result),
		});
		// handingOver is still set after a last review the user handed over.
		const clean = summary.stopped === "no-suggestions" && summary.rounds === 1 && !this.handingOver;
		if (summary.stopped !== "no-suggestions" && summary.stopped !== "max-rounds") return { ...summary, clean };
		this.loopFinishing = true;
		return { ...summary, clean, delivery: await this.finishTurn(signal, o.task) };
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
		for (const role of this.panes) {
			this.sendNowPending[role] = false;
			this.clearWakeup(role);
		}
		// Interrupt first so a backend waiting on a permission answer sees the turn is cancelled, not just denied.
		this.loopCtl?.abort();
		const interrupts = this.panes.filter((r) => this.running[r] !== undefined).map((r) => this.backends[r]!.interrupt());
		for (const id of this.permissions.keys()) this.answerPermission(id, false);
		for (const id of this.questions.keys()) this.answerQuestion(id, undefined);
		await Promise.all(interrupts);
	}

	// --- permissions ---

	private askPermission(role: Role, req: PermissionRequest): Promise<boolean> {
		const id = `p${++this.permSeq}`;
		return new Promise((resolve) => {
			this.permissions.set(id, { role, req, resolve });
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

	/** Throws when the role's model or effort is fixed (RoleOption.fixed). */
	private assertNotFixed(role: Role, what: "model" | "effort") {
		const cfg = this.config(role);
		if (cfg.fixed?.[what]) throw new Error(cfg.fixed.reason ?? `The ${cfg.label}'s ${what} is fixed.`);
	}

	/** Throws when a switch to `to` (chat's or edit's spec/effort) would change a fixed model or effort; a spec or
	 *  effort the role already runs is no change. */
	private assertCanSwitch(role: Role, to: { spec?: string; effort?: Effort } | undefined) {
		const b = this.backends[role]!;
		if (to?.spec !== undefined && to.spec.trim() !== `${b.kind}:${b.getModel()}`) this.assertNotFixed(role, "model");
		if (to?.effort !== undefined && to.effort !== b.getEffort()) this.assertNotFixed(role, "effort");
	}

	async setModel(role: Role, spec: string): Promise<void> {
		const cfg = this.config(role);
		this.assertNotFixed(role, "model");
		this.assertIdle(role, role === SIMPLIFIER);
		const { kind, model } = this.o.parseSpec(spec.trim());
		const old = this.backends[role]!;
		let text: string;
		let researchOff = false;
		const lost = " This is a new backend, so the conversation was lost.";
		if (kind === old.kind) {
			this.newConversation.delete(role);
			await old.setModel(model);
			if (this.newConversation.delete(role)) {
				this.forgetConversation(role);
				text = `Model set to ${kind}:${model}. It runs in another agent, so the conversation was lost.`;
			} else text = `Model set to ${kind}:${model}.`;
		} else {
			// A switch to Claude keeps the effort the old model ran at (agy's and OpenCode's model id suffix); without one,
			// the builder default (the simplifier has none).
			const effort = kind !== "claude" ? undefined : old.getEffort() ?? (role === SIMPLIFIER ? undefined : cfg.effort ?? DEFAULTS.builder.effort);
			this.backends[role] = this.make(role, kind, model, effort, false);
			if (role === this.primary && this.research && !this.backends[role].setResearch) {
				this.research = false;
				researchOff = true;
			}
			this.forgetConversation(role);
			await old.close().catch(() => {});
			text = `Switched to ${kind}:${model}.${lost}${researchOff ? " It has no research mode, so research mode was turned off." : ""}`;
		}
		this.emit({ type: "info", role, text, setting: `model:${role}` });
		this.usage[role] = undefined;
		this.emitState();
		if (this.usageTimer) void this.refreshUsage(role);
	}

	/** Bookkeeping for a role whose conversation is gone (a new backend, or one that moved to another agent). */
	private forgetConversation(role: Role) {
		if (role === SIMPLIFIER) this.reviewerCleared = true;
		this.interrupted = undefined;
		this.continuable[role] = false;
		this.clearWakeup(role);
		if (role === this.primary) this.lastBuilderText = undefined;
	}

	async setEffort(role: Role, effort: Effort): Promise<void> {
		if (!EFFORTS.includes(effort)) throw new Error(`Unknown effort "${effort}".`);
		this.assertPane(role);
		this.assertNotFixed(role, "effort");
		this.assertIdle(role, role === SIMPLIFIER);
		await this.backends[role]!.setEffort(effort);
		this.emit({ type: "info", role, text: `Effort set to ${effort}.`, setting: `effort:${role}` });
		this.emitState();
	}

	setFinish(finish: Finish) {
		this.assertLoop();
		if (!FINISHES.includes(finish)) throw new Error(`Finish must be one of ${FINISHES.join(", ")}.`);
		this.finish = finish;
		this.emitState();
	}

	/** Changes the model and/or effort of the primary agent's implementer subagents; applies from its next query, so
	 *  it works mid-turn. Omitted fields keep their value. */
	setImplementer(change: { model?: string; effort?: Effort }) {
		// The implementers are part of the primary agent's model choice.
		this.assertNotFixed(this.primary, "model");
		const backend = this.backends[this.primary]!;
		if (!backend.setImplementer) throw new Error(`The ${this.primary}'s backend has no implementer subagents.`);
		const model = change.model ?? this.implementer.model;
		const effort = change.effort ?? this.implementer.effort;
		if (!isValidImplementerModel(model)) throw new Error("Implementer model must be an alias (sonnet, opus, haiku, fable), inherit, or a Claude model id (claude-…).");
		if (!EFFORTS.includes(effort)) throw new Error(`Unknown effort "${effort}".`);
		const next = { model, effort };
		this.implementer = next;
		backend.setImplementer({ ...next });
		this.emit({ type: "info", role: this.primary, text: `Implementers set to ${next.model} · ${next.effort}.`, setting: "implementer" });
		this.emitState();
	}

	/** Turns research mode on or off for the primary agent: it keeps its conversation but only reads and answers in the
	 *  chat. Needs the primary idle and no loop running. */
	setResearch(on: boolean) {
		const role = this.primary;
		const backend = this.backends[role]!;
		if (!this.features.research) throw new Error("Research mode is off for this session.");
		this.assertIdle(role);
		if (!backend.setResearch) throw new Error(`The ${role}'s backend (${backend.kind}:${backend.getModel()}) has no research mode.`);
		if (on === this.research) return;
		this.research = on;
		backend.setResearch(on);
		this.emit({
			type: "info",
			role,
			text: on ? "Research mode on: the builder only reads and answers in the chat. Send /research to go back to building." : "Research mode off: the builder can change files again.",
			setting: "research",
		});
		this.emitState();
	}

	/** Renames the session (/rename): the title is one trimmed line and is kept over generated ones, edits and /clear.
	 *  Empty clears it, and the next task is titled again. Allowed at any time. */
	rename(title: string) {
		const next = normalizeSessionTitle(title) || undefined;
		// Pinning the current generated title changes only titleManual, which still has to reach the saved transcript.
		const changed = next !== this.title || !!next !== this.titleManual;
		this.titleSeq++;
		this.titleManual = !!next;
		this.titleRequested = !!next;
		this.titleSource = undefined;
		this.title = next;
		if (changed) this.emitState();
	}

	/** Turns YOLO on or off for this session's agents. Allowed at any time (mid-turn, loop running); a permission
	 *  prompt already pending stays for the user to answer. Side chats are read-only and ignore it. */
	setYolo(on: boolean) {
		if (on === this.yolo) return;
		this.yolo = on;
		for (const backend of Object.values(this.backends)) backend?.setYolo?.(on);
		this.emit({
			type: "info",
			role: this.primary,
			text: on ? "YOLO on: agents in this chat run tools without asking for permission. Send /yolo to turn permission prompts back on." : "YOLO off: agents ask for permission again.",
			setting: "yolo",
		});
		this.emitState();
	}

	/** Turns this session's Loop switch on or off. Allowed at any time; a loop already running is not affected. */
	setLoopEnabled(on: boolean) {
		this.assertLoop();
		if (on === this.loopEnabled) return;
		this.loopEnabled = on;
		this.emitState();
	}

	setRounds(n: number) {
		this.assertLoop();
		if (!isValidRounds(n)) throw new Error("Rounds must be a whole number from 0 to 20.");
		this.rounds = n;
		this.emitState();
	}

	/** Starts a fresh conversation for one role, or for every pane when no role is given. */
	async reset(role?: Role): Promise<void> {
		if (role !== undefined) this.assertPane(role);
		const roles = role !== undefined ? [role] : this.panes;
		// A single simplifier reset is allowed between its loop turns; /clear-all is not.
		for (const r of roles) this.assertIdle(r, role === SIMPLIFIER);
		if (roles.includes(SIMPLIFIER)) this.reviewerCleared = true;
		// A loop resume spans every role, so it is no longer valid after any reset.
		this.interrupted = undefined;
		// One promise for the whole reset, registered for every role before anything is awaited.
		const p = (async () => {
			for (const r of roles) await this.resetRole(r);
		})();
		for (const r of roles) this.resetting[r] = p;
		this.emitState();
		try {
			await p;
		} finally {
			for (const r of roles) if (this.resetting[r] === p) delete this.resetting[r];
			// The reset counted as busy: deliver questions it held back, and tell clients it is over, even if it failed.
			this.flushQuestions();
			this.emitState();
		}
	}

	/** Drops what is tied to the conversation r's agent had before its backend was reset. */
	private forgetAgentState(r: Role) {
		this.clearWakeup(r);
		for (const [id, t] of this.bgTasks) if (t.role === r) this.bgTasks.delete(id);
		delete this.peersSeen[r];
		delete this.continuable[r];
	}

	private async resetRole(r: Role): Promise<void> {
		await this.btwClose(r);
		// The housekeeping a previous reset left (its cleared marker and notice) is not part of the conversation.
		const gone = this.log.filter((e) => "role" in e && e.role === r && e.type !== "cleared" && !(e.type === "info" && e.text === FRESH_CONVERSATION_TEXT));
		if (gone.length) {
			try {
				this.o.onArchive?.({ role: r, events: gone });
			} catch {
				// Archiving is best effort: it must not stop the reset.
			}
		}
		await this.backends[r]!.reset();
		this.forgetAgentState(r);
		this.steerQueue[r] = [];
		this.afterQueue[r] = [];
		// Questions it queued in the old conversation must not reach the fresh one.
		this.outstanding = this.outstanding.filter((e) => e.q.role !== r);
		if (r === this.primary) {
			this.lastBuilderText = undefined;
			// The sidebar names a session by its title, else its last task: clear both or the old task shows.
			this.lastTask = undefined;
			if (!this.titleManual) {
				this.title = undefined;
				this.titleRequested = false;
				this.titleSeq++;
			}
			// A /review that titled the session stays in the simplifier's pane, but no longer holds the title.
			this.titleSource = undefined;
			// The pull requests belong to the conversation the builder had: a fresh one starts without them.
			this.prs?.clear();
		}
		this.log = this.log.filter((e) => !("role" in e) || e.role !== r);
		// A title kept over the reset (a /rename, or one from /review instructions when another pane is cleared) stays
		// even when its message goes.
		if (this.titleSource && !this.log.includes(this.titleSource)) this.titleSource = undefined;
		// Other roles' loop messages hold checkpoints in r's old conversation: an edit must not rewind r to one. New
		// objects, so events already handed out by history() stay as they were.
		this.log = this.log.map((e) => {
			if (e.type !== "user" || e.source !== "chat" || e.checkpoints?.[r] === undefined) return e;
			const { [r]: _, ...rest } = e.checkpoints;
			const { checkpoints: _old, ...base } = e;
			const next = Object.keys(rest).length ? { ...base, checkpoints: rest } : base;
			if (e === this.titleSource) this.titleSource = next;
			return next;
		});
		for (const [id, role] of this.openOutstanding) if (role === r) this.closeOutstanding(id);
		this.detailed = this.detailed.filter((e) => this.log.includes(e));
		this.emit({ type: "cleared", role: r });
		this.emit({ type: "info", role: r, text: FRESH_CONVERSATION_TEXT });
	}

	/** Models for each backend kind, cached per kind. A kind whose listing fails is left out. */
	async listModels(): Promise<Partial<Record<BackendKind, ModelInfo[]>>> {
		// Kinds no role runs yet are probed too, so any role (the builder included) can switch to them.
		// Kinds a role runs are always listed; other kinds only when the app supports them (SessionOptions.kinds).
		const kinds = new Set<BackendKind>([...this.panes.map((r) => this.backends[r]!.kind), ...(this.o.kinds ?? (["claude", "agy"] as const))]);
		for (const kind of kinds) {
			if (this.modelCache[kind]) continue;
			const role = this.panes.find((r) => this.backends[r]!.kind === kind);
			let probe: Backend | undefined;
			try {
				// A factory that refuses the kind (throws) just leaves it out, like a failed listing.
				if (!role) probe = this.o.create(kind, { role: this.primary, model: PROBE_MODELS[kind], side: true });
				this.modelCache[kind] = await (role ? this.backends[role]! : probe!).listModels();
			} catch (e) {
				// A probed kind that fails (not installed or not signed in) is simply not offered.
				if (role) this.emit({ type: "error", role, message: `Could not list ${kind} models: ${errorText(e)}` });
			} finally {
				await probe?.close().catch(() => {});
			}
		}
		return { ...this.modelCache };
	}

	/** The slash commands (skills) the role's agent offers, cached until its backend is replaced; [] for a backend without any or when listing fails (not cached). */
	async listCommands(role: Role): Promise<AgentCommand[]> {
		this.assertPane(role);
		const cached = this.commandCache[role];
		if (cached) return cached;
		const backend = this.backends[role]!;
		let commands: AgentCommand[];
		try {
			commands = (await backend.listCommands?.()) ?? [];
		} catch {
			// A failed listing may be transient: offer none for now, and try again next time.
			return [];
		}
		// Not cached if the backend was replaced while listing.
		if (this.backends[role] === backend) this.commandCache[role] = commands;
		return commands;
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
		const off = this.sideChatOff[role];
		if (off) throw new Error(off.reason ?? "The side chat is off right now.");
		if (!text.trim()) throw new Error("Type a question after /btw.");
		let current = this.btws[role];
		if (current && (current.status === "forking" || current.busy)) throw new Error("The side chat is still answering.");
		if (!current) {
			const main = this.backends[role]!;
			const { kind } = main;
			// Reserve the slot before the async fork so a concurrent btw is rejected and btwClose can cancel us.
			const reserved: BtwChat = { status: "forking" };
			this.btws[role] = reserved;
			try {
				const resumeSessionId = await main.fork?.();
				if (this.btws[role] !== reserved) return; // closed or reset while forking
				const backend = this.o.create(kind, {
					role,
					model: main.getModel(),
					effort: kind === "claude" ? main.getEffort() : undefined,
					side: true,
					resumeSessionId,
					askPermission: async () => false,
					...(this.features.suggestions && { suggestSessions: { folders: () => this.openFolders?.() ?? [] } }),
				});
				current = { status: "open", backend, busy: true, log: [] };
				this.btws[role] = current; // replaces the reservation: from here on this object is the chat's identity
			} catch (e) {
				if (this.btws[role] === reserved) delete this.btws[role];
				throw e;
			}
		}
		const chat = current;
		if (chat.status !== "open") return;
		const { backend } = chat;
		const live = () => this.btws[role] === chat;
		chat.busy = true;
		const emit = (e: BtwEvent) => {
			recordBtw(chat.log, e);
			this.emitBtw(e);
		};
		emit({ type: "btw", kind: "user", role, text });
		try {
			const r = await backend.send(text, (event) => live() && emit({ type: "btw", kind: "agent", role, event }));
			if (live()) emit({ type: "btw", kind: "end", role, stopReason: r.stopReason, ...(r.error && { error: r.error }) });
		} catch (e) {
			if (live()) emit({ type: "btw", kind: "end", role, stopReason: "error", error: errorText(e) });
		} finally {
			chat.busy = false;
		}
	}

	/** The events of every open side chat (pane order), so a socket that connects later can rebuild them. */
	btwHistory(): BtwEvent[] {
		return this.panes.flatMap((r) => {
			const chat = this.btws[r];
			return chat?.status === "open" ? chat.log : [];
		});
	}

	/** Stops the side chat's current answer, keeping the chat open; the running btw() then ends as cancelled. */
	async btwStop(role: Role): Promise<void> {
		this.assertPane(role);
		const chat = this.btws[role];
		if (!chat) return;
		// Still forking: there is no backend to interrupt yet, so cancel the whole chat.
		if (chat.status === "forking") return this.btwClose(role);
		if (!chat.busy) return;
		await chat.backend.interrupt().catch(() => {});
	}

	/** Turns the role's side chat (/btw) off or on. While off, btw throws `reason` (default "The side chat is off right now.")
	 *  and an open side chat is closed now. Reported as RoleState.sideChatOff. */
	async setSideChat(role: Role, enabled: boolean, reason?: string): Promise<void> {
		this.assertPane(role);
		const was = this.sideChatOff[role];
		if (enabled) delete this.sideChatOff[role];
		else this.sideChatOff[role] = { ...(reason && { reason }) };
		if (!enabled) await this.btwClose(role);
		if (enabled !== !was || (!enabled && was?.reason !== reason)) this.emitState();
	}

	/** Changes the role's fixed model and/or effort while the session lives (RoleOption.fixed): `undefined` lifts it.
	 *  The refusals and RoleState.fixed follow at once; the model and effort the role runs are left as they are. */
	setFixed(role: Role, fixed: FixedRole | undefined): void {
		this.assertPane(role);
		const cfg = this.config(role);
		const was = cfg.fixed;
		if (!!was === !!fixed && was?.model === fixed?.model && was?.effort === fixed?.effort && was?.reason === fixed?.reason) return;
		if (fixed) cfg.fixed = { ...fixed };
		else delete cfg.fixed;
		this.emitState();
	}

	/** Closes the role's side chat, if open, and disposes of its backend. */
	async btwClose(role: Role): Promise<void> {
		this.assertPane(role);
		const chat = this.btws[role];
		if (!chat) return;
		delete this.btws[role];
		this.emitBtw({ type: "btw", kind: "closed", role });
		if (chat.status !== "open") return;
		await chat.backend.interrupt().catch(() => {});
		await chat.backend.close().catch(() => {});
	}

	async close(): Promise<void> {
		await Promise.all(this.panes.map((r) => this.btwClose(r)));
		this.stopUsagePolling();
		this.prs?.close();
		for (const r of this.panes) this.clearWakeup(r, false);
		await this.stop().catch(() => {});
		await Promise.all(this.panes.map((r) => this.backends[r]!.close().catch(() => {})));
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

/** The role list from SessionOptions: roles as given, else builder and simplifier from their fields. */
function roleOptions(o: SessionOptions): RoleOption[] {
	if (o.roles) return o.roles;
	if (!o.builder) throw new Error("SessionOptions needs roles or a builder.");
	const list: RoleOption[] = [{ id: "builder", ...o.builder }];
	if (o.simplifier) list.push({ id: SIMPLIFIER, ...o.simplifier });
	return list;
}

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

/** A role's side chat: reserved while its backend is being forked (counts as busy), then open with its own backend and event log. */
type BtwChat = { status: "forking" } | { status: "open"; backend: Backend; busy: boolean; log: BtwEvent[] };

/** Appends to a side chat's log; a streamed text/thinking delta extends the previous one (as a copy: the original was already emitted). */
function recordBtw(log: BtwEvent[], e: BtwEvent) {
	const prev = log.at(-1);
	if (e.kind === "agent" && (e.event.type === "text" || e.event.type === "thinking") && !("parentId" in e.event && e.event.parentId)) {
		const p = prev?.kind === "agent" ? prev.event : undefined;
		if (p && p.type === e.event.type && !("parentId" in p && p.parentId)) {
			log[log.length - 1] = { ...e, event: { ...p, text: (p as { text: string }).text + e.event.text } as typeof e.event };
			return;
		}
	}
	log.push(e);
}
