import {
	forkSession,
	getSessionMessages,
	query,
	type AgentDefinition,
	type CanUseTool,
	type HookCallback,
	type Options,
	type Query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeExecutable } from "../compiled.ts";
import { cleanupSettings } from "./claude-settings.ts";
import { callInput, toolDescription, toolOutput, toolText } from "./tool-detail.ts";
import { type ContextCategory, type ContextTokens, contextTokens, contextUsed, contextWindow } from "@get-ouroboros/ouroboros-protocol/context";
import { agentListSummary } from "@get-ouroboros/ouroboros-protocol/agentList";
import { isTaskStopTool, parseTaskStop, taskStopSummary } from "@get-ouroboros/ouroboros-protocol/taskStop";
import { parseClaudeUsage, type Usage } from "@get-ouroboros/ouroboros-protocol/usage";
import { runWithFallback } from "./fallback.ts";
import { isReadOnlyCommand, readOnlyCommandPolicy } from "./read-only.ts";
import { type ReadOnlySandbox, readOnlySandbox, sandboxAvailable } from "./sandbox.ts";
import { CORRECTNESS_CHECK, DESIGN_CHECK } from "../review-criteria.ts";
import { DELIVERED_NOTE, TaskTracker } from "./tasks.ts";
import { FEEDBACK_LIST_NOTE, FEEDBACK_LIST_TOOL, FEEDBACK_NOTE, FEEDBACK_SERVER, FEEDBACK_TOOL, FeedbackCallers, type FeedbackSubagent, feedbackServer } from "./feedback-tool.ts";
import { NOTIFY_NOTE, NOTIFY_SERVER, NOTIFY_TOOL, notifyHook, notifyServer, type UserNotification } from "./notify-tool.ts";
import { type SessionSuggestion, SUGGEST_NOTES, SUGGEST_SERVER, SUGGEST_TOOL, suggestHook, suggestServer } from "./suggest-tool.ts";
import { MESSAGE_NOTE, MESSAGE_TOOL, messageHook, sessionsServer, WAIT_NOTE, WAIT_SERVER, WAIT_TOOL, waitHook } from "./wait-tool.ts";
import { CANCEL_QUESTION_TOOL, QUESTION_NOTE, QUESTION_SERVER, QUESTION_TOOL, questionTools } from "./question-tool.ts";
import { isNarration } from "./thinking-kind.ts";
import { ApiUsageTracker, type ApiUsage } from "../api-usage.ts";
import { wakeupDelay, wakeupFromInput } from "../wakeup.ts";
import { formatSeconds } from "@get-ouroboros/ouroboros-protocol/schedule";
import { type AgentCommand, type AgentEvent, type Backend, type BackendOptions, DEFAULTS, type Effort, EFFORTS, type FeedbackInput, type ImageAttachment, type ImplementerSettings, type ModelInfo, OTHER_OPTION, type PermissionAnswer, type PermissionRequest, type Question, type QuestionAnswer, relativePath, type Role, type TurnResult, WAIT_TOOL_NAME } from "@get-ouroboros/ouroboros-protocol/types";

/** Kept here for importers of this module; the policy lives in read-only.ts, shared by every backend. */
export { isReadOnlyCommand };

/** How long an interrupted turn may take to stop before its query is aborted. */
const INTERRUPT_GRACE_MS = 3000;
/** After the last background task of a finished turn settles, how long to wait for the model to wake up and reply
 *  to its notification before the turn is closed anyway (a turn also closes when the CLI reports it is idle). Once
 *  the model is working again the wait ends only with its next result, however long its tools take. */
const TASK_SETTLE_MS = 15000;

type UUID = ReturnType<typeof crypto.randomUUID>;
/** What a tool row shows of its call, as its "started" event carried it. */
type ToolInfo = Omit<Extract<AgentEvent, { type: "tool" }>, "type" | "id" | "status" | "input" | "output" | "agentId">;

const STATIC_MODELS = ["claude-mythos-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

/** The builder's `implementer` subagent, running on the given model and effort. */
const implementerAgent = ({ model, effort }: ImplementerSettings): AgentDefinition => ({
	description:
		"Implements a well-defined piece of code: give it the goal, the files involved and any constraints. " +
		"It writes the code, checks it, and reports what it changed.",
	prompt:
		"You are an implementer. Carry out the implementation task you are given: read the relevant code, " +
		"make the changes, and check they work (type-check or run tests when that is cheap). " +
		"Stay within the scope you were given. When done, report briefly which files you changed, " +
		"what you changed, and anything left unfinished or uncertain.",
	model,
	effort,
});

const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
const READ_ONLY_TOOLS_WITH_BASH = [...READ_ONLY_TOOLS, "Bash"];

// The simplifier's subagent: reviews one slice of the codebase, first for correctness, then for simplifications. The
// simplifier always spawns at least one for the correctness check. The session's PreToolUse hooks (the read-only
// Bash check) apply to it as well.
const REVIEWER: AgentDefinition = {
	description:
		"Reviews one slice of the codebase, read-only: first for correctness (bugs), then for simplifications. Give it " +
		"the task, the files or area to cover and what changed. It reports verified findings and never edits files.",
	prompt:
		"You are a reviewer. Review the slice of code you are given in two passes, in this order.\n\n" +
		`Pass 1, correctness: ${CORRECTNESS_CHECK}\n\n` +
		"Pass 2, only after pass 1: look for simplifications that keep the behaviour the same: duplication, dead code, " +
		"needless indirection, code that could reuse an existing helper. Report each with its file and line and the " +
		"change to make. Don't suggest simplifying code that pass 1 found wrong; the bug gets fixed first. " +
		`${DESIGN_CHECK}\n\n` +
		"Report in two sections, Correctness first, then Simplifications; write \"none\" for an empty section. " +
		"Never edit files. Stay within your slice.",
	tools: READ_ONLY_TOOLS_WITH_BASH,
};
// Added to the reviewer's prompt when Bash runs in the read-only sandbox (see SIMPLIFIER_SANDBOX).
const REVIEWER_SANDBOX =
	" Bash runs in a read-only sandbox, so you may run the relevant test or type-check to confirm a suspected bug " +
	"before you report it. Your $TMPDIR is a scratch folder of your own, not shared with the other reviewers, so keep " +
	"scratch files there.";

// Put in front of each prompt to the builder. Without it, a request like "when sending a message to a
// subagent, show it in the main agent UI" reads as an instruction about the agent's own behavior: the agent acts it
// out, or treats it as a preference and invents a different task. In tests, a line in the system prompt didn't stop
// this; this note in the message did.
const TASK_NOTE =
	"<system-reminder>\nThe message below is a task: a change or question about the project in your working " +
	"directory. Unless it explicitly asks you to remember something or to change how you work, it is not a " +
	"preference to save to memory or a rule about your own behavior.\n</system-reminder>\n\n";

// How the read-only agents' subagents run: subagentOnly keeps them in the foreground, so their reports come back as the
// Agent calls' results. Without this the agent expects background agents and has no tool to wait for them.
const foregroundNote = (subagent: string) =>
	`\`${subagent}\` subagents run in the foreground: send all their Agent calls in one message so they run in ` +
	"parallel; each call returns with the subagent's report when it finishes. If a call still comes back as launched " +
	"in the background, end your turn with a one-line note: the turn stays open, you are woken with the report, and " +
	"you write the rest of your reply then.";

// The research mode's subagent: investigates one question or area, read-only (see RESEARCH_APPEND). Its tools are
// set per query: the read-only ones the researcher itself gets, without AskUserQuestion and Agent.
const RESEARCHER: Omit<AgentDefinition, "tools"> = {
	description:
		"Investigates one question or area of the codebase, read-only, and looks things up on the web when useful. Give " +
		"it the question, where to look and what you already know. It reports findings with file and line references " +
		"and never edits files.",
	prompt:
		"You are a researcher. Investigate the question or area you are given: read the code, search it, run read-only " +
		"commands and look things up on the web when that helps. Report what you found with file and line references, " +
		"and say what you could not confirm. Never edit files or change anything. Stay within your question.",
};
// Added to the researcher's prompt when Bash runs in the read-only sandbox (see SIMPLIFIER_SANDBOX).
const RESEARCHER_SANDBOX =
	" Bash runs in a read-only sandbox, so you may run the relevant test or script to confirm a finding. Your $TMPDIR " +
	"is a scratch folder of your own, not shared with the other researchers, so keep scratch files there.";

// Put in front of each prompt while research mode is on (instead of TASK_NOTE): the conversation so far may be full of
// building tasks, which would otherwise read as a precedent for editing.
const RESEARCH_NOTE =
	"<system-reminder>\nThe message below is a question to investigate and answer in the chat. Don't edit files or " +
	"change anything, even if earlier messages in this conversation did.\n</system-reminder>\n\n";

const RESEARCH_APPEND =
	"You are in research mode: the user switched you from building to researching. Investigate and answer: read the " +
	"code, search it, run read-only commands and look things up on the web when useful. Report your findings in the " +
	"chat with file and line references. Never edit files or change anything (no commits, installs or writes); your " +
	"tools are read-only. If the user asks for a change, explain how it could be done, and say they can send " +
	"/research to switch back to building. For a broad question, split the investigation among parallel " +
	"`researcher` subagents, giving each a clear, self-contained question, and check what they report against the " +
	"code. " + foregroundNote("researcher") + " ";
const RESEARCH_END = "Always print your full answer in the chat reply; never save it to a file.";

const BUILDER_APPEND =
	"You plan and orchestrate. For a new task: first read enough of the code to understand it, and if anything " +
	"important is ambiguous, ask the user clarifying questions with AskUserQuestion before changing anything. Then " +
	"outline in the chat, briefly, the solution you will build: the approach, the files involved and how you will " +
	"split the work. Don't wait for approval; go on to delegate the implementation to `implementer` subagents, " +
	"giving each a clear, self-contained task (goal, files, constraints, and the parts of your outline it needs, " +
	"since it doesn't see this conversation); run several in parallel when the pieces are independent. Make trivial " +
	"edits yourself. Before you finish, check what the implementers report against the code (read the diff), and " +
	"fix or re-delegate whatever falls short.";

const SIMPLIFIER_ROLE =
	"You are a reviewer. Read the code, check it for correctness, then suggest concrete simplifications, but never " +
	"edit files: your output is findings for another agent to act on. ";
// Left out of the role prompt when `readOnlyBash` is false (the agent has no Bash then).
const SIMPLIFIER_BASH =
	"Use Bash only for read-only git commands such as `git diff`, `git log` and `git grep` to see what changed, " +
	"read-only `gh` commands such as `gh pr view` and `gh api` (GET only) to read a pull request or review the task " +
	"links to, `ls` and `find` (without -exec or -delete) to look around, and `rg` (without --pre) to search; you " +
	"may chain several with `&&`, but pipes, redirects and double quotes are not allowed: put patterns in single " +
	"quotes, e.g. `find . -name '*.ts'` or `rg 'a|b'`. ";
// Used instead of SIMPLIFIER_BASH when Bash runs in the OS sandbox (see readOnlySandbox).
const SIMPLIFIER_SANDBOX =
	"Bash runs in a read-only sandbox: you may run any command to inspect the code or to confirm a finding, such as " +
	"the tests, the type-check or the linter. Writes to the working directory fail (a temp dir is writable for " +
	"scratch files; each subagent has its own $TMPDIR) and the network is blocked, except that the read-only `gh` " +
	"commands (`gh pr view`, `gh api` as a GET and the like) still work. Don't try to work around the sandbox, and " +
	"don't write files. ";
const SIMPLIFIER_END = "Always print your full review in the chat reply; never save it to a file.";

// The /btw side chat forks the builder's conversation, whose history reads as a stream of tasks; this keeps it
// answering questions instead of carrying them out or delegating them.
const SIDE_APPEND =
	"You are answering a side question (/btw) the user asked alongside the main conversation, which another agent " +
	"carries on. Answer it directly and concisely in the chat, from the conversation so far and by reading the code " +
	"if needed. Don't carry out tasks, neither this question nor ones from earlier in the conversation: don't edit " +
	"files, don't change anything, don't delegate or spawn subagents. If the user asks for a change, explain how it " +
	"could be done; they'll ask the main agent for it.";

// Put in front of each side prompt (see TASK_NOTE): the forked history is full of tasks, and without this the
// question can be taken for one more.
const SIDE_NOTE =
	"<system-reminder>\nThe message below is a side question to answer in the chat, not a task to act on or " +
	"delegate. Don't edit files or spawn subagents.\n</system-reminder>\n\n";

// The web UI gives a code block Run and Paste buttons only when its fence names a shell language (see SHELL_LANGS in
// the web package's markdown.ts); an unlabeled fence renders as plain code, so a command the agent hands the user
// can't be run from the transcript.
export const SHELL_FENCE_NOTE =
	"When you give the user a shell command to run, put it in a fenced code block labeled `sh` (```sh), never in an " +
	"unlabeled fence: the UI adds Run and Paste buttons only to code blocks labeled with a shell language.";

const REVIEWERS_NOTE =
	"After reading enough of the codebase to see the change's shape, always spawn at least one read-only `reviewer` " +
	"subagent with the Agent tool for the correctness check: one covering the whole change for a small change, or, " +
	"for a large one, several in parallel, each on a slice (by package, module or concern). Check what the `reviewer` " +
	"subagents report against the code yourself, drop findings that don't hold up, and merge the rest into one " +
	"review, correctness findings first. " + foregroundNote("reviewer");

/** Options for {@link ClaudeBackend}: the shared {@link BackendOptions} plus Claude-specific hooks. */
export interface ClaudeBackendOptions extends BackendOptions {
	/**
	 * Called once per Claude API response the backend's queries make (the main agent's and its subagents'), with its
	 * model and token counts: `parentId` is the Agent tool call of a subagent's response and absent for the main
	 * agent's. A response cut off by a stop is reported with the counts known by then. A subagent's response is known
	 * from a snapshot only (its stream is not delivered), so its output may be partial. Counts the stream does not
	 * show (the rest of a subagent's output, the CLI's own side calls) are reported at each turn's result, per model,
	 * as an extra call with `unattributed: true`; they come from the result's `modelUsage`, which the CLI may or may not
	 * restore when a query resumes the session, so each query's first result infers which, from the previous totals
	 * and the counts the responses showed (a backend constructed with `resumeSessionId` has no previous totals: its
	 * first result reports the remainder only when it looks plausible). A turn cancelled before its result is caught
	 * up only when the totals carry over. Not called for the idle queries (model listing and usage lookups), which
	 * make no model calls. A throw is ignored.
	 */
	onApiUsage?: (usage: ApiUsage) => void;
	/**
	 * Adjust the Claude Agent SDK options before each query starts. `idle` is true for the queries that never run a
	 * turn (model listing and usage lookups) and false for every turn's query (after the default options are built).
	 * `side` is true when this backend is a /btw side chat (see {@link side}). Return the options to use; the
	 * default is to use them unchanged. In research mode the builder's options are read-only too, plus web search, the
	 * `researcher` agent and its hook. A read-only backend's options hold a `tools` list, the read-only Bash gate and
	 * (for the simplifier) the reviewer agent and its hook; see {@link reviewers} and {@link readOnlyBash} to drop
	 * them without replacing them. A turn's options may already hold `mcpServers` (the feedback, question and wait tools, and with `suggestSessions` the suggest tool) and
	 * `hooks.PreToolUse` (the feedback tool's hooks, which approve it and tell which subagent filed an entry, and
	 * the AskUserQuestion hook): merge into them rather than replace them. The `agents` you return are the ones a
	 * subagent's feedback entry takes its model from.
	 *
	 * With the feedback tool on, the default `systemPrompt` (the claude_code preset) has FEEDBACK_NOTE appended,
	 * which tells the agent the tool exists and when to use it. Replacing `systemPrompt` drops that note: the agent
	 * keeps the tool but the prompt no longer mentions it, so append FEEDBACK_NOTE (exported by this package) to your
	 * own prompt.
	 */
	configure?: (options: Options, ctx: { idle: boolean; side: boolean }) => Options;
	/** This backend is a /btw side chat (the factory's `side` option); reported to `configure`. */
	side?: boolean;
	/**
	 * Whether the read-only simplifier (not a side chat) may spawn read-only `reviewer` subagents. Undefined or true
	 * keeps the default: the `reviewer` agent, the Agent tool, the hook that allows only that agent and the note
	 * telling the simplifier to use it. False leaves all four out. Dropping them never adds capability.
	 */
	reviewers?: boolean;
	/**
	 * Whether a read-only backend (`readOnly` or `side`, or the builder in research mode; ignored otherwise) gets Bash, gated to read-only git and gh
	 * commands, `ls`, `find` and `rg`. Undefined or true keeps the default. False leaves Bash out of the tools (the
	 * reviewer agent's too), drops the gate and the Bash sentences of the role prompt. Dropping them never adds
	 * capability.
	 */
	readOnlyBash?: boolean;
	/**
	 * Whether a read-only backend's Bash runs in the OS sandbox (macOS Seatbelt, Linux bubblewrap): then it may run any
	 * command, the kernel blocks writes to the working directory and the network is blocked (only the read-only gh
	 * commands, which run outside the sandbox, reach GitHub). Undefined
	 * uses the sandbox when this machine can run it. False never does: Bash stays limited to the allowlist. True
	 * forces it on whatever the machine (the query fails if it can't run). Ignored for the builder outside research mode and when
	 * `readOnlyBash` is false.
	 */
	readOnlySandbox?: boolean;
	/**
	 * The note put in front of each prompt (see TASK_NOTE): a string replaces it, false drops it. Undefined keeps the
	 * default: the note for the builder (the research note while research mode is on), a side-question note for a /btw
	 * side chat, none for the read-only simplifier.
	 */
	taskNote?: string | false;
	/**
	 * How long, in milliseconds, a turn whose prompts are all answered waits for background tasks still running.
	 * When it runs out the remaining tasks are stopped and the turn ends. Undefined waits for them indefinitely.
	 */
	taskWaitMs?: number;
	/**
	 * How the main agent's thinking reaches `onEvent`. Narration (prose the agent wrote before a tool call in the
	 * same response) comes back from the API as a thinking block holding a one-line summary, and only the block's
	 * signature, which arrives at its end, says which it is.
	 * - "separate" (default): each thinking block is held until it ends, then emitted whole as a `narration` or a
	 *   `thinking` event. Thinking shows a block at a time.
	 * - "live": thinking deltas are emitted as `thinking` events as they stream, narration included (it is not told
	 *   apart).
	 * Messages that arrive whole (subagents') have their narration emitted as `narration` events either way.
	 */
	narration?: "separate" | "live";
	/**
	 * How the main agent's text written before a tool call in the same API response reaches `onEvent`. It often
	 * arrives as ordinary text blocks, and nothing says a tool call follows until it does.
	 * - "text" (default): text deltas are emitted as `text` events as they stream.
	 * - "narration": the text of each response is held until it is known whether the response calls a tool. If it
	 *   does, the text is emitted as one `narration` event (and is not part of the turn's text); otherwise it is
	 *   emitted as `text`, a response at a time rather than delta by delta.
	 * Subagents' text is not affected.
	 */
	preToolText?: "text" | "narration";
}

/** The note put in front of each prompt for these options; "" for none. */
export function taskNoteFor({ taskNote, readOnly, side, research }: Pick<ClaudeBackendOptions, "taskNote" | "readOnly" | "side" | "research">): string {
	if (taskNote !== undefined) return taskNote || "";
	if (side) return SIDE_NOTE;
	if (readOnly) return "";
	return research ? RESEARCH_NOTE : TASK_NOTE;
}

export class ClaudeBackend implements Backend {
	readonly kind = "claude" as const;
	readonly role: Role;
	/**
	 * Changes the implementer subagent's model and effort for the next query. Absent on a read-only backend
	 * (`readOnly` or `side`), which gets no implementer subagents: the Session offers the Implementers picker and
	 * `/implementer` only when the primary backend has it.
	 */
	readonly setImplementer?: (settings: ImplementerSettings) => void;
	/** Switches research mode on or off for the next turn (see Backend.setResearch). Absent on a read-only backend. */
	readonly setResearch?: (on: boolean) => void;
	/** Research mode: read-only tools plus web search, the research prompt, no implementers. Never set when read-only. */
	private research = false;
	/** YOLO (see Backend.setYolo): read when a query is built and by canUseTool at each tool call. */
	private yolo: boolean;
	private model: string;
	private effort: Effort | undefined;
	/** Models to fall back to, in order, while the current one is unavailable; cleared by an explicit setModel. */
	private fallbacks: string[];
	private implementer: ImplementerSettings;
	private sessionId: string | undefined;
	private window?: number; // context window the SDK reported for the current model
	private contextUsed?: number; // last context count emitted
	/** The session's cumulative cost as of its last result (the SDK reports cost cumulatively over a resumed session), so a
	 *  turn's cost is the difference. Undefined for a resumed session whose total at resume is unknown: its first result
	 *  can't be split into this turn and earlier ones. */
	private sessionCost: number | undefined = 0;
	/** Tracks the API responses of every query for onApiUsage, and the session's cumulative token counts the way
	 *  {@link sessionCost} tracks its cost; set when onApiUsage is. */
	private apiUsage: ApiUsageTracker | undefined;
	private running: { abort: AbortController; waits: AbortController; cancelled: boolean; input: InputStream; q: Pick<Query, "interrupt" | "stopTask" | "setPermissionMode"> & { cancelAsyncMessage?: (uuid: string) => Promise<boolean> }; onCancel: () => void } | undefined;
	/** The uuid the next send()'s prompt is stamped with, set by checkpoint(), and the session it was taken in (null:
	 *  none yet). Dropped once the session changes otherwise (reset, rewind), so it never lands in another one. */
	private nextPrompt?: { session: string | null; id: UUID };
	private feedbackSeen = new Set<string>(); // feedback already handed on, so a repeat is not filed twice
	private feedbackCallers = new FeedbackCallers(); // which subagent, if any, made each feedback call
	/** The submit_question and cancel_question tools, when outstandingQuestions is given. */
	private questions?: ReturnType<typeof questionTools>;
	private agentTypes = new Map<string, string>(); // subagent agent_id -> its subagent_type, for permission prompts
	/** Subagent agent_id -> the Agent call that started it and that call's row. Kept across turns: a subagent resumed
	 *  by SendMessage in a later turn still reports under its original call. */
	private agentCalls = new Map<string, { id: string; tool: ToolInfo }>();
	/** Agent tool id -> its subagent_type and effort. Kept across turns, like agentCalls: a subagent resumed by
	 *  SendMessage in a later turn still reports under its original call, at its original effort. */
	private subCalls = new Map<string, { type: string; effort?: Effort }>();

	/** TASK_SETTLE_MS; tests shorten it. */
	protected taskSettleMs = TASK_SETTLE_MS;

	constructor(protected opts: ClaudeBackendOptions) {
		this.role = opts.role;
		this.model = opts.model;
		this.fallbacks = [...(opts.fallbackModels ?? [])];
		this.implementer = { ...(opts.implementer ?? DEFAULTS.implementer) };
		this.yolo = !!opts.yolo;
		if (!opts.readOnly && !opts.side) {
			this.setImplementer = (settings) => void (this.implementer = { ...settings });
			this.research = !!opts.research;
			this.setResearch = (on) => void (this.research = on);
		}
		this.effort = opts.effort;
		const oq = opts.outstandingQuestions;
		if (oq) this.questions = questionTools((q) => oq.submit({ ...q, role: this.role }), (id) => oq.cancel(id));
		this.sessionId = opts.resumeSessionId;
		this.sessionCost = opts.resumeSessionId ? opts.resumeCostUsd : 0;
		if (opts.onApiUsage) this.apiUsage = new ApiUsageTracker((u) => this.opts.onApiUsage?.(u), !opts.resumeSessionId);
	}

	/** Turns YOLO on or off. A running query keeps the permission mode it started in, so: canUseTool allows at once
	 *  while it is on (a query started without it still escalates), and turning it off puts a bypassing query back in
	 *  auto mode so prompts return within the turn. */
	setYolo(on: boolean) {
		this.yolo = on;
		const q = this.running?.q;
		if (on || !q) return;
		try {
			void Promise.resolve(q.setPermissionMode("auto")).catch(() => {});
		} catch {}
	}

	async listModels(): Promise<ModelInfo[]> {
		const q = this.idleQuery();
		try {
			const models = await q.supportedModels();
			if (models.length) return models.map((m) => ({ id: m.value, name: m.displayName }));
		} catch {
			// fall through to the static list
		} finally {
			q.close();
		}
		return STATIC_MODELS.map((id) => ({ id, name: id }));
	}

	/** The agent's skills and custom slash commands (not the CLI's built-in ones); rejects when they can't be listed. */
	async listCommands(): Promise<AgentCommand[]> {
		const q = this.idleQuery();
		try {
			return (await q.supportedCommands()).filter((c) => !c.builtin).map((c) => ({ name: c.name, description: c.description, ...(c.argumentHint && { argumentHint: c.argumentHint }) }));
		} finally {
			q.close();
		}
	}

	/** A session whose input stream never sends a message: no paid turn runs. */
	protected idleQuery() {
		const options: Options = { cwd: this.opts.cwd, pathToClaudeCodeExecutable: claudeExecutable(), settingsDelivery: "initialize" };
		return query({ prompt: (async function* (): AsyncGenerator<SDKUserMessage> {})(), options: this.opts.configure?.(options, { idle: true, side: !!this.opts.side }) ?? options });
	}

	async usage(): Promise<Usage | undefined> {
		const q = this.idleQuery();
		try {
			// Ask for usage first: the idle query ends the CLI's stdin once initialized, so a request sent after awaiting
			// supportedModels() (the initialize reply, no extra request) would be dropped.
			const [r, models] = await Promise.all([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), q.supportedModels().catch(() => [])]);
			// An alias such as "default" names no model; per-model limits (e.g. Fable's) match the id it resolves to.
			const u = parseClaudeUsage(r, models.find((m) => m.value === this.model)?.resolvedModel ?? this.model);
			if (u) return u;
		} catch {
			// no plan limits (API key, Bedrock, ...) or an older CLI: fall back to cost
		} finally {
			q.close();
		}
		// The idle query's session has no cost; report this backend's own running total instead.
		// Unknown after a resume without a saved total: omit it rather than show a wrong figure until the first result.
		return { windows: [], sessionCostUsd: this.sessionCost };
	}

	getModel(): string {
		return this.model;
	}

	async setModel(id: string): Promise<void> {
		this.model = id;
		this.fallbacks = []; // an explicitly chosen model gets no fallback chain
		this.window = undefined;
	}

	getEffort(): Effort | undefined {
		return this.effort;
	}

	async setEffort(effort: Effort): Promise<void> {
		this.effort = effort;
	}

	async send(prompt: string, onEvent: (e: AgentEvent) => void, images?: ImageAttachment[]): Promise<TurnResult> {
		// interrupt() returns at once with the text so far, without waiting for the CLI to wind the turn down.
		let onCancel!: () => void;
		const cancelled = new Promise<void>((r) => (onCancel = r));
		let ended = false;
		let partial = "";
		const startSession = this.sessionId;
		const startCost = this.sessionCost;
		const startUsage = this.apiUsage?.snapshot();
		// The checkpoint's uuid goes on the first attempt's prompt only: a retry may land in the same session.
		let promptId = this.nextPrompt?.session === (this.sessionId ?? null) ? this.nextPrompt.id : undefined;
		this.nextPrompt = undefined;
		const work = runWithFallback(
			this.model,
			this.fallbacks,
			(model, produced) => {
				this.model = model;
				const id = promptId;
				promptId = undefined;
				return this.runQuery(
					prompt,
					(e) => {
						if (ended) return;
						if (e.type === "text" && !e.parentId) partial += e.text;
						if (e.type !== "notice" && e.type !== "context") produced();
						onEvent(e);
					},
					images,
					onCancel,
					id,
				);
			},
			(from, to) => {
				// Remember the hop so later turns start on the model that works.
				this.fallbacks = this.fallbacks.slice(this.fallbacks.indexOf(to) + 1);
				this.window = undefined;
				// The failed attempt may have recorded the prompt in a new session; retry from where the turn began.
				const reverted = this.sessionId !== startSession;
				if (reverted) {
					this.sessionId = startSession;
					this.opts.onSessionId?.(startSession);
				}
				// Its results counted against that session: the turn's session keeps the total it had (saved again after
				// onSessionId, which drops the saved cost with the session id).
				if (reverted) this.apiUsage?.restore(startUsage);
				if (reverted || this.sessionCost !== startCost) {
					this.sessionCost = startCost;
					if (startSession && startCost !== undefined) this.opts.onSessionCost?.(startCost);
				}
				if (!ended) onEvent({ type: "notice", text: `${from} unavailable, falling back to ${to}` });
			},
		);
		const stopped = cancelled.then((): TurnResult => {
			ended = true;
			return { text: partial, stopReason: "cancelled" };
		});
		return Promise.race([work, stopped]);
	}

	private async runQuery(prompt: string, onEvent: (e: AgentEvent) => void, images: ImageAttachment[] | undefined, onCancel: () => void, promptId?: UUID): Promise<TurnResult> {
		const abort = new AbortController();
		// Streaming input, so steer() can push messages into the live query.
		const input = new InputStream();
		input.push(taskNoteFor({ ...this.opts, research: this.research }) + prompt, undefined, images, undefined, promptId);
		// Ends this query's wait_for_sessions calls the moment the turn is stopped or ends, without the abort's grace.
		const waits = new AbortController();
		const tools = new Map<string, ToolInfo>();
		// wait_for_sessions calls whose pending sessions came before their tool_use block: the first list and the latest.
		const pendingWaits = new Map<string, { first: string; latest: string }>();
		const onWaitPending = (id: string, pending: string[]) => {
			// Aborted when the turn is stopped or ends: a late update has no row to go to.
			if (waits.signal.aborted) return;
			const summary = oneLineSummary(pending.join(", "));
			const tool = tools.get(id);
			if (!tool) {
				pendingWaits.set(id, { first: pendingWaits.get(id)?.first ?? summary, latest: summary });
				return;
			}
			// The first list stays as the call's summary, so its finished row names the sessions it waited on.
			if (!tool.summary) tools.set(id, { ...tool, summary });
			onEvent({ type: "tool", id, ...tool, summary, status: "started" });
		};
		const onSuggest = (s: SessionSuggestion) => {
			// Dropped once the turn is stopped or ends, so a call during the interrupt's wind-down doesn't show after "Stopped".
			if (waits.signal.aborted) return;
			onEvent({ type: "suggestion", prompt: s.prompt, ...(s.title && { title: s.title }), ...(s.cwd && { cwd: s.cwd }) });
		};
		const onNotify = (n: UserNotification) => {
			if (waits.signal.aborted) return;
			onEvent({ type: "notify", message: n.message, ...(n.title && { title: n.title }) });
		};
		const options = this.buildOptions(abort, AbortSignal.any([abort.signal, waits.signal]), onWaitPending, onSuggest, onNotify);
		const q = this.startQuery(input.messages(), options);
		const run = { abort, waits, cancelled: false, input, q, onCancel };
		this.running = run;
		let costUsd: number | undefined = 0; // undefined: the cost of this turn is unknown (see sessionCost)
		// This query's own share: a cancelled query still winding down never touches the next one's responses.
		const apiUsage = this.apiUsage?.startQuery();
		const messages = new Set<string>(); // SendMessage tool ids, shown as agent-message events rather than tool rows
		const handbacks = new Map<string, string>(); // Agent tool id -> its subagent's SubagentHandback message
		const streamed = new Set<string>(); // message ids whose text arrived as deltas
		const subContext = new Map<string, number>(); // Agent tool id -> its subagent's last reported context
		const commands = new Map<string, string>(); // Bash/Monitor tool id -> its command
		const wakeups = new Map<string, Record<string, unknown>>(); // top-level ScheduleWakeup tool id -> its input
		let text = ""; // top-level assistant text, exactly as emitted
		let newBlock = false;
		// Top-level thinking blocks (by stream index) held back until their signature, which says whether the block is
		// narration, has arrived at the end of the block.
		const thinking = new Map<number, { text: string; signature?: string }>();
		const flushThinking = (index: number) => {
			const b = thinking.get(index);
			thinking.delete(index);
			if (b?.text.trim()) onEvent({ type: isNarration(b.signature) ? "narration" : "thinking", text: b.text });
		};
		/** Blocks still held: cut off at the end of a message or turn, or by a stream that started over. */
		const flushAllThinking = () => {
			for (const i of thinking.keys()) flushThinking(i);
		};
		// With preToolText "narration": the top-level text of the response being streamed, held until it is known
		// whether the response calls a tool.
		const holdText = this.opts.preToolText === "narration";
		let held = "";
		let heldNewBlock = false;
		const flushHeld = (as: "text" | "narration") => {
			const t = held;
			held = "";
			heldNewBlock = false;
			if (as === "narration") {
				if (t.trim()) onEvent({ type: "narration", text: t });
			} else if (t) {
				newBlock = true;
				emitText(t);
			}
		};
		let tokens: ContextTokens | undefined; // the last main-agent response's counts
		let categories: ContextCategory[] | undefined; // the SDK's /context categories, as of the last turn end
		const agentReports = new Map<string, string>(); // subagent agent_id -> its SubagentHandback message
		const tasks = new TaskTracker(undefined, undefined, (taskId, toolId) => ({
			type: this.agentTypes.get(taskId) ?? (toolId ? this.subCalls.get(toolId)?.type : undefined),
			report: agentReports.get(taskId),
			command: toolId ? commands.get(toolId) : undefined,
		}));
		// Every prompt has been answered but background tasks were still running: the turn stays open (the query, and
		// so the tasks, end when it closes) and the model's replies to their notifications still belong to it.
		let waiting = false;
		let replied = false; // the model produced top-level output since the last result
		let idle = false; // the CLI said it is idle since the last result
		// The model is in the middle of a turn (it produced top-level output, retried or compacted, or the CLI said it is running, since the
		// last result or idle): no settle wait applies, since a foreground tool, a permission prompt or a
		// wait_for_sessions call can keep it quiet for minutes before its result.
		let working = false;
		/** The error of the last API retry since the last result or top-level output, if any: the model's request is failing (or a running
		 *  task's, which can't be told apart). A turn that settles with one pending failed rather than finished. */
		let retrying: string | undefined;
		let waitUntil: number | undefined; // when waiting on tasks stops (taskWaitMs), from the first wait
		/** How long to wait for the next message before the turn is over; undefined waits for it. A message the model has
		 *  not answered yet (a steer, a stop message) keeps the turn open until its result. */
		const settleAfter = (): number | undefined => {
			if (!waiting || input.hasPending()) return undefined;
			if (tasks.running()) return waitUntil === undefined ? undefined : Math.max(0, waitUntil - Date.now());
			return idle ? 0 : working ? undefined : this.taskSettleMs;
		};
		const emitContext = (used: number) => {
			this.contextUsed = used;
			onEvent({ type: "context", used, size: this.window ?? contextWindow(this.model), ...(tokens && { tokens }), ...(categories && { categories }) });
		};
		const emitText = (t: string) => {
			if (newBlock && text) t = `\n\n${t}`;
			newBlock = false;
			text += t;
			onEvent({ type: "text", text: t });
		};

		try {
			const it = q[Symbol.asyncIterator]();
			let read: Promise<IteratorResult<SDKMessage>> | undefined; // the in-flight read, kept across wake-ups
			let resultStop: string | undefined; // stop reason of a success result still waiting on unanswered messages
			while (true) {
				read ??= it.next();
				const next: IteratorResult<SDKMessage> | "settled" | "woken" = await raceNext(read, settleAfter(), (wake) => input.onCancel(wake));
				if (next === "woken") {
					// A cancel emptied the unanswered messages: the result already seen may now end the turn.
					if (resultStop !== undefined && !input.hasPending()) {
						const stopReason = resultStop;
						resultStop = undefined;
						waiting = tasks.running() > 0;
						if (waiting && this.opts.taskWaitMs !== undefined) waitUntil ??= Date.now() + this.opts.taskWaitMs;
						if (!waiting) {
							read.catch(() => {}); // the query is closed next; its pending read may reject
							return { text, stopReason, costUsd };
						}
					}
					continue;
				}
				read = undefined;
				if (next === "settled") {
					flushAllThinking();
					flushHeld("text");
					if (retrying !== undefined) return { text, stopReason: "error", error: `The API kept failing (${retrying}), so the turn was cut off.`, costUsd };
					return { text, stopReason: "end_turn", costUsd };
				}
				if (next.done) break;
				const msg: SDKMessage = next.value;
				idle = msg.type === "system" && msg.subtype === "session_state_changed" && msg.state === "idle";
				if (msg.type === "system" && msg.subtype === "session_state_changed") working = msg.state !== "idle";
				// Frames name the user messages their turn has consumed: a steer listed there reached the model.
				const consumed = msg as { user_message_uuid?: string; user_message_uuids?: string[] };
				input.consumed([...(consumed.user_message_uuids ?? []), ...(consumed.user_message_uuid ? [consumed.user_message_uuid] : [])]);
				if (msg.session_id && msg.session_id !== this.sessionId) {
					// A session other than the one resumed: its starting total is unknown.
					if (this.sessionId !== undefined) {
						this.sessionCost = undefined;
						this.apiUsage?.invalidate();
					}
					this.sessionId = msg.session_id;
					this.opts.onSessionId?.(msg.session_id);
				}
				const top = !("parent_tool_use_id" in msg) || msg.parent_tool_use_id === null;

				if (msg.type === "stream_event") {
					apiUsage?.stream(msg.event, msg.parent_tool_use_id);
					// A response is coming, so the API is answering again (retries carry no agent, so a subagent's counts too).
					if (msg.event.type === "message_start") retrying = undefined;
					if (!top) continue;
					const ev = msg.event;
					if (ev.type === "message_start") {
						flushAllThinking();
						flushHeld("text");
						streamed.add(ev.message.id);
						replied = working = true;
					}
					else if (ev.type === "content_block_start" && ev.content_block.type === "text") {
						if (holdText) heldNewBlock = true;
						else newBlock = true;
					} else if (holdText && ev.type === "content_block_start" && ev.content_block.type.endsWith("tool_use")) flushHeld("narration");
					else if (holdText && ev.type === "message_delta") {
						// Text after a server tool's result can be the answer; text in a response that stops for a tool is not.
						if (ev.delta.stop_reason === "tool_use") flushHeld("narration");
					}
					else if (ev.type === "content_block_start" && ev.content_block.type === "thinking" && this.opts.narration !== "live") thinking.set(ev.index, { text: "" });
					else if (ev.type === "content_block_delta") {
						if (ev.delta.type === "text_delta") {
							if (holdText) {
								if (heldNewBlock && held) held += "\n\n";
								heldNewBlock = false;
								held += ev.delta.text;
							} else emitText(ev.delta.text);
						}
						else if (ev.delta.type === "thinking_delta") {
							const b = thinking.get(ev.index);
							if (b) b.text += ev.delta.thinking;
							else onEvent({ type: "thinking", text: ev.delta.thinking });
						} else if (ev.delta.type === "signature_delta") {
							const b = thinking.get(ev.index);
							if (b) b.signature = (b.signature ?? "") + ev.delta.signature;
						}
					} else if (ev.type === "content_block_stop") flushThinking(ev.index);
					else if (ev.type === "message_stop") {
						flushAllThinking();
						flushHeld("text");
					}
				} else if (msg.type === "assistant") {
					apiUsage?.assistant(msg.message, msg.parent_tool_use_id);
					if (top) replied = working = true;
					// The CLI's own error message for the main agent (e.g. after its retries gave up) is a failure; any
					// other assistant message means the API is answering again.
					if (!msg.error) retrying = undefined;
					else if (top) retrying = msg.error;
					if (msg.error && top) onEvent({ type: "notice", text: `API error: ${msg.error}` });
					// Only the main agent's requests fill this conversation's context; subagents have their own.
					if (top) {
						const used = contextUsed(msg.message.usage);
						if (used && used !== this.contextUsed) {
							tokens = contextTokens(msg.message.usage);
							categories = undefined; // stale once the conversation grows
							emitContext(used);
						}
					} else if (msg.parent_tool_use_id) {
						this.feedbackCallers.seen(msg.agent_id, msg.message.model);
						const call = this.subCalls.get(msg.parent_tool_use_id);
						if (msg.agent_id && call) remember(this.agentTypes, msg.agent_id, call.type);
						const ev = subagentContext(msg.parent_tool_use_id, msg.message.model, msg.message.usage, subContext, call ? call.effort : this.effort);
						if (ev) onEvent(ev);
					}
					// Top-level text written before a tool call (with preToolText "narration"): all of it when the response stopped
					// for a tool, else what comes before its last tool block (a server tool's result can be followed by the answer).
					const content = msg.message.content;
					const lastTool = holdText && top ? content.findLastIndex((b) => b.type.endsWith("tool_use")) : -1;
					const stoppedForTool = holdText && top && msg.message.stop_reason === "tool_use";
					// A tool call in a streamed response after the text held so far: that text came before it.
					if (streamed.has(msg.message.id) && (stoppedForTool || (lastTool >= 0 && lastTool > content.findLastIndex((b) => b.type === "text")))) flushHeld("narration");
					for (const [i, block] of content.entries()) {
						if (block.type === "tool_use") {
							const args = (block.input ?? {}) as Record<string, unknown>;
							if (typeof args.command === "string") commands.set(block.id, args.command);
							if (block.name === "ScheduleWakeup" && top) wakeups.set(block.id, args);
							const sent = agentMessage(block.name, args);
							if (sent) {
								messages.add(block.id);
								agentReports.delete(sent.to); // a resumed subagent must not show its previous run's report
								onEvent({ type: "agent-message", id: block.id, ...sent, parentId: msg.parent_tool_use_id ?? undefined });
								continue;
							}
							const early = block.name === WAIT_TOOL ? pendingWaits.get(block.id) : undefined;
							pendingWaits.delete(block.id);
							const stopped = isTaskStopTool(block.name) ? tasks.description(str(args.task_id) || str(args.shell_id)) : undefined;
							const summary = early?.first || (stopped ? taskStopSummary({ command: stopped }) : summarize(block.name, args, this.opts.cwd));
							const description = toolDescription(args, summary);
							const subagentType = subagentKind(block.name, args);
							const launch = subagentType ? subagentLaunch(options.agents, subagentType, args, this.model, this.effort) : undefined;
							if (subagentType) remember(this.subCalls, block.id, { type: subagentType, effort: launch?.effort });
							const tool = { name: toolName(block.name, args), summary, ...(description && { description }), ...(subagentType && { subagentType }), parentId: msg.parent_tool_use_id ?? undefined };
							tools.set(block.id, tool);
							if (block.name === "SubagentHandback" && msg.parent_tool_use_id && typeof args.message === "string") {
								handbacks.set(msg.parent_tool_use_id, args.message);
								if (msg.agent_id) agentReports.set(msg.agent_id, args.message);
							}
							onEvent({ type: "tool", id: block.id, ...tool, ...launch, ...(early && { summary: early.latest }), status: "started", input: callInput(block.name, args) });
						} else if (block.type === "thinking" && (!top || !streamed.has(msg.message.id))) {
							// Whole thinking blocks (subagents', or a top-level message that was not streamed): only narration is shown.
							if (isNarration(block.signature) && block.thinking.trim()) onEvent({ type: "narration", text: block.thinking, ...(!top && { parentId: msg.parent_tool_use_id ?? undefined }) });
						} else if (block.type === "text" && !top) {
							// Subagent text arrives whole; it is shown under the subagent, not in the turn's text.
							if (block.text.trim()) onEvent({ type: "text", text: block.text, parentId: msg.parent_tool_use_id ?? undefined });
						} else if (block.type === "text" && top && !streamed.has(msg.message.id)) {
							// Not streamed (e.g. a synthetic error message): emit it whole.
							if (stoppedForTool || i < lastTool) {
								if (block.text.trim()) onEvent({ type: "narration", text: block.text });
							} else {
								newBlock = true;
								emitText(block.text);
							}
						}
					}
				} else if (msg.type === "user") {
					const content = msg.message.content;
					if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) apiUsage?.toolResult(msg.parent_tool_use_id);
					// A subagent's hand-back may arrive later as an injected message: attach it to its Agent call.
					for (const t of typeof content === "string" ? [content] : content.flatMap((b) => (b.type === "text" ? [b.text] : []))) {
						const hb = parseHandback(t);
						// Awaited after the Agent call's result, or (a resumed subagent) after a later run.
						const call = hb && this.agentCalls.get(hb.agentId);
						if (!hb?.report || !call) continue;
						onEvent({ type: "tool", id: call.id, ...call.tool, status: "completed", output: hb.report, agentId: hb.agentId });
					}
					if (typeof content === "string") continue;
					for (const block of content) {
						if (block.type !== "tool_result") continue;
						if (messages.has(block.tool_use_id)) {
							if (block.is_error) onEvent({ type: "notice", text: `Message not delivered: ${toolOutput(block.content) ?? "unknown error"}` });
							continue;
						}
						const scheduled = wakeups.get(block.tool_use_id);
						if (scheduled) {
							wakeups.delete(block.tool_use_id);
							// The CLI's own timer dies with this query, so the session keeps the wakeup and fires it. A stopped
							// turn's late result must not schedule one after Stop cleared it.
							if (!block.is_error && !run.cancelled) {
								const w = wakeupFromInput(scheduled, Date.now());
								if (w !== null) this.opts.onWakeup?.(w);
							}
						}
						const tool = tools.get(block.tool_use_id) ?? { name: "tool", summary: "" };
						const agentText = tool.name.startsWith("Agent(") && !block.is_error ? toolText(block.content) : undefined;
						const r = agentText !== undefined ? parseAgentResult(agentText) : undefined;
						// Launched in the background: still running; its hand-back or background task settles it later.
						const status = block.is_error ? "failed" : r?.launched ? "started" : "completed";
						const agentId = r?.agentId;
						if (agentId) this.agentCalls.set(agentId, { id: block.tool_use_id, tool });
						// An Agent call's report in full: it is shown as the subagent's reply.
						const output = r ? r.report || (r.delivered ? (handbacks.get(block.tool_use_id) ?? "").trim() : "") || undefined : toolOutput(block.content);
						// ListAgents: the row's summary counts what the listing holds.
						const listed = tool.name === "ListAgents" && !block.is_error && output ? agentListSummary(output) : undefined;
						// TaskStop: on success the row names what was stopped.
						const stoppedTask = isTaskStopTool(tool.name) && !block.is_error ? parseTaskStop(output) : undefined;
						const stoppedSummary = stoppedTask?.kind === "stopped" && stoppedTask.command ? taskStopSummary(stoppedTask) : undefined;
						onEvent({ type: "tool", id: block.tool_use_id, ...tool, ...((listed || stoppedSummary) && { summary: listed ?? stoppedSummary }), status, output, ...(agentId && { agentId }) });
						for (const img of resultImages(block.content)) onEvent({ type: "image", ...img, parentId: block.tool_use_id });
					}
				} else if (msg.type === "tool_use_summary") {
					if (msg.summary.trim()) onEvent({ type: "tool-summary", summary: msg.summary.trim(), toolIds: msg.preceding_tool_use_ids });
				} else if (msg.type === "system") {
					const hadTasks = tasks.running() > 0;
					for (const ev of tasks.handle(msg)) onEvent(ev);
					if (msg.subtype === "api_retry") retrying = String(msg.error_status ?? msg.error ?? "unknown");
					// The model retrying or compacting before its first output: it is working. With tasks running these may be
					// theirs, so they only count once none is; a retry seen meanwhile counts when the last task ends (the woken
					// model's request may still be failing), so the turn waits for its outcome rather than closing as finished.
					const retried = msg.subtype === "api_retry" || (hadTasks && retrying !== undefined);
					if (!tasks.running() && (retried || msg.subtype === "compact_boundary" || (msg.subtype === "status" && msg.status !== null))) working = true;
					if (msg.subtype === "compact_boundary") {
						tokens = categories = undefined;
						emitContext(msg.compact_metadata.post_tokens ?? 0);
					}
					const notice = noticeFor(msg);
					if (notice) onEvent({ type: "notice", text: notice });
				} else if (msg.type === "result") {
					apiUsage?.result(msg.modelUsage);
					if (run.cancelled) break;
					flushAllThinking();
					flushHeld("text");
					// A crashed or failed run's result may carry a zeroed total, not the session's: it says nothing about cost.
					const zeroed = msg.total_cost_usd === 0 && (msg.is_error || msg.subtype !== "success");
					if (!zeroed) {
						const delta = this.sessionCost === undefined ? undefined : msg.total_cost_usd >= this.sessionCost ? msg.total_cost_usd - this.sessionCost : msg.total_cost_usd;
						costUsd = delta === undefined || costUsd === undefined ? undefined : costUsd + delta;
						if (msg.total_cost_usd !== this.sessionCost) {
							this.sessionCost = msg.total_cost_usd;
							this.opts.onSessionCost?.(msg.total_cost_usd);
						}
					}
					const window = contextWindow(this.model, msg.modelUsage);
					const fresh = this.contextUsed !== undefined ? await contextCategories(q) : undefined;
					if (fresh) categories = fresh;
					if (window !== this.window || fresh) {
						this.window = window;
						if (this.contextUsed !== undefined) emitContext(this.contextUsed);
					}
					// A steer either folds into the running turn or, if it arrived too late, runs as its own
					// turn with its own result. Keep reading until every message we sent has been answered.
					const uuids = msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : undefined);
					const answered = input.answered(uuids, msg.queued_turn_count, replied);
					// A later result supersedes one that was waiting on unanswered messages.
					resultStop = undefined;
					replied = working = false;
					retrying = undefined;
					if (msg.subtype === "success" && !msg.is_error) {
						// A message still unanswered: the turn is not over, so it is not waiting on tasks either.
						if (!answered) {
							waiting = false;
							resultStop = msg.stop_reason ?? "end_turn";
							continue;
						}
						// Background tasks still running: keep reading. When one settles the CLI wakes the model,
						// which may reply (and take steers) before this turn is over.
						waiting = tasks.running() > 0;
						if (waiting && this.opts.taskWaitMs !== undefined) waitUntil ??= Date.now() + this.opts.taskWaitMs;
						if (waiting) continue;
						return { text, stopReason: msg.stop_reason ?? "end_turn", costUsd };
					}
					if (msg.subtype === "error_max_turns" || msg.subtype === "error_max_budget_usd") {
						return { text, stopReason: msg.subtype.slice("error_".length), costUsd };
					}
					const detail = msg.subtype === "success" ? msg.result : `${msg.subtype}: ${msg.errors.join("; ")}`;
					throw new Error(`Claude turn failed: ${detail || "unknown error"}`);
				}
			}
			if (run.cancelled) return { text, stopReason: "cancelled" };
			throw new Error("Claude session ended without a result");
		} catch (err) {
			if (run.cancelled) return { text, stopReason: "cancelled" };
			throw err instanceof Error ? err : new Error(String(err));
		} finally {
			waits.abort();
			apiUsage?.flush(); // responses cut off by a stop or a failure: what was known
			if (this.running === run) this.running = undefined;
			// A block cut off by the end of the turn: keep what it said.
			flushAllThinking();
			flushHeld("text");
			for (const ev of tasks.abandon()) onEvent(ev);
			input.end();
			q.close();
		}
	}

	/** Starts a turn's query; tests replace it with a scripted one. */
	protected startQuery(prompt: AsyncIterable<SDKUserMessage>, options: Options): Query {
		return query({ prompt, options });
	}

	async steer(text: string, images?: ImageAttachment[]): Promise<false | { delivered: Promise<boolean>; cancel: () => Promise<boolean> }> {
		const run = this.running;
		if (!run || run.cancelled || run.input.ended) return false;
		// "next": fold into the running turn at its next step rather than waiting for the turn to end.
		const { promise: delivered, resolve } = Promise.withResolvers<boolean>();
		const uuid = run.input.push(text, "next", images, resolve);
		const cancel = () => run.input.cancel(uuid, run.q.cancelAsyncMessage?.bind(run.q));
		return { delivered, cancel };
	}

	async stopTask(id: string): Promise<void> {
		const run = this.running;
		if (!run || run.cancelled) throw new Error("That task is no longer running.");
		await run.q.stopTask(id);
	}

	async interrupt(): Promise<void> {
		const run = this.running;
		if (!run) return;
		if (run.cancelled) return;
		run.cancelled = true;
		// Before onCancel: the session counts as idle from then on, so it must no longer count as waiting.
		run.waits.abort();
		run.onCancel();
		// A control interrupt ends the turn cleanly and keeps the session's transcript intact, so the next
		// send() resumes the same conversation. If the CLI doesn't stop promptly, abort the query.
		// send() has already returned; this only winds the query down in the background.
		const fallback = setTimeout(() => run.abort.abort(), INTERRUPT_GRACE_MS);
		void run.q.interrupt().catch(() => {
			clearTimeout(fallback);
			run.abort.abort();
		});
	}

	/** The session as it is now and the uuid the next prompt will carry (the CLI keeps it as the entry's uuid). */
	checkpoint(): string {
		// Until a prompt carries the uuid, a checkpoint taken at the same point of the same conversation reuses it, so
		// every checkpoint taken there stays valid (another role's checkpoint at a loop's start, then a chat's, say).
		const s = this.sessionId ?? null;
		if (this.nextPrompt?.session !== s) this.nextPrompt = { session: s, id: crypto.randomUUID() };
		return JSON.stringify({ s, u: this.nextPrompt.id });
	}

	async fork(): Promise<string | undefined> {
		if (!this.sessionId) return undefined;
		return (await forkSession(this.sessionId, { dir: this.opts.cwd })).sessionId;
	}

	/** Forks the checkpoint's session up to the entry before its prompt and continues the fork; the original session
	 *  is left untouched, so earlier checkpoints stay valid. A prompt that opened its session just resets. */
	async rewind(checkpoint: string): Promise<void> {
		const cp = JSON.parse(checkpoint) as { s: string | null; u: string };
		// Nothing was sent since the checkpoint: the conversation is still there.
		if (cp.u === this.nextPrompt?.id && cp.s === (this.sessionId ?? null)) return;
		if (!cp.s) return this.reset();
		const messages = await getSessionMessages(cp.s, { dir: this.opts.cwd, includeSystemMessages: true });
		const i = messages.findIndex((m) => m.uuid === cp.u);
		if (i < 0) throw new Error("That message is not in the agent's saved conversation, so it cannot be edited.");
		if (i === 0) return this.reset();
		const { sessionId } = await forkSession(cp.s, { dir: this.opts.cwd, upToMessageId: messages[i - 1]!.uuid });
		this.sessionId = sessionId;
		this.nextPrompt = undefined;
		this.opts.onSessionId?.(sessionId);
		this.sessionCost = undefined; // the fork's total is that of an earlier point in the conversation
		this.apiUsage?.invalidate();
		this.contextUsed = undefined;
	}

	async reset(): Promise<void> {
		this.sessionId = undefined;
		this.nextPrompt = undefined;
		this.opts.onSessionId?.(undefined);
		this.sessionCost = 0;
		this.apiUsage?.reset();
		this.contextUsed = undefined;
		this.agentCalls.clear(); // a new session has none of the old subagents
		this.subCalls.clear();
	}

	async close(): Promise<void> {
		await this.interrupt();
	}

	/** Hands feedback to onFeedback once per distinct entry; the text returned is the tool's result. `from`: the
	 *  subagent that filed it, if one did. The same category, title and details count as a repeat whoever files them. */
	protected async submitFeedback(input: FeedbackInput, from?: FeedbackSubagent): Promise<string> {
		const key = JSON.stringify([input.category, input.title, input.details]);
		if (this.feedbackSeen.has(key)) return "Already recorded.";
		await this.opts.onFeedback!({ ...input, role: this.role, kind: this.kind, model: this.model, ...from });
		this.feedbackSeen.add(key);
		return "Feedback recorded. Continue with your task.";
	}

	/** `waits`: ends the query's wait_for_sessions calls (default: the abort's signal). */
	protected buildOptions(abort: AbortController, waits: AbortSignal = abort.signal, onWaitPending?: (toolUseId: string, pending: string[]) => void, onSuggest: (s: SessionSuggestion) => void = () => {}, onNotify: (n: UserNotification) => void = () => {}): Options {
		const { cwd, askPermission, askQuestion, onFeedback, listFeedback } = this.opts;
		// A /btw side chat is read-only whatever the factory passed.
		const readOnly = this.opts.readOnly || !!this.opts.side;
		// Research mode (the builder only) reads like the read-only simplifier for tools, plus the web and `researcher`s.
		const research = this.research && !readOnly;
		const limited = readOnly || research;
		let agents: Options["agents"]; // this query's agent definitions, after configure
		// The simplifier (not a /btw side chat, also read-only) may split its review among reviewer subagents.
		const reviewers = readOnly && !this.opts.side && this.opts.reviewers !== false;
		const bash = limited && this.opts.readOnlyBash !== false;
		const sandboxed = bash && (this.opts.readOnlySandbox ?? sandboxAvailable());
		const sandbox = sandboxed ? readOnlySandbox(cwd) : undefined;
		const bashNote = sandboxed ? SIMPLIFIER_SANDBOX : bash ? SIMPLIFIER_BASH : "";
		const role = this.opts.side ? SIDE_APPEND : research ? `${RESEARCH_APPEND}${bashNote}${RESEARCH_END}` : readOnly ? `${SIMPLIFIER_ROLE}${bashNote}${SIMPLIFIER_END}` : BUILDER_APPEND;
		const waitForPeers = limited ? undefined : this.opts.waitForPeers;
		const sendToPeer = limited ? undefined : this.opts.sendToPeer;
		const suggestNote = this.opts.side ? SUGGEST_NOTES.side : readOnly ? SUGGEST_NOTES.simplifier : SUGGEST_NOTES.builder;
		const append = [
			reviewers ? `${role} ${REVIEWERS_NOTE}` : role,
			SHELL_FENCE_NOTE,
			this.questions && QUESTION_NOTE,
			waitForPeers && WAIT_NOTE,
			sendToPeer && MESSAGE_NOTE,
			this.opts.suggestSessions && suggestNote,
			this.opts.notifyUser && NOTIFY_NOTE,
			onFeedback && `${FEEDBACK_NOTE}${listFeedback ? ` ${FEEDBACK_LIST_NOTE}` : ""}`,
		]
			.filter(Boolean)
			.join("\n\n");
		const options: Options = {
			cwd,
			pathToClaudeCodeExecutable: claudeExecutable(),
			// Inline settings go over stdin, not the command line other users can read.
			settingsDelivery: "initialize",
			model: this.model,
			// The SDK's own in-turn fallback for overloads; it re-tries the primary each turn.
			...(this.fallbacks.length && { fallbackModel: this.fallbacks.join(",") }),
			effort: this.effort,
			resume: this.sessionId,
			abortController: abort,
			includePartialMessages: true,
			thinking: { type: "adaptive", display: "summarized" },
			settingSources: ["user", "project", "local"],
			systemPrompt: { type: "preset", preset: "claude_code", append },
		};
		const cleanup = cleanupSettings(this.opts.cleanupPeriodDays?.(), cwd);
		// Each Bash call of a read-only agent starts in the working directory, as the gate assumes, and a `cd` never
		// persists: the sandboxed CLI makes a `.claude/.cc-writes` staging folder in the shell's current directory, so
		// a persisted `cd` would leave one in the tree under review. Flag settings, not options.env, so that a settings
		// file's env can't turn it off: the CLI applies the flag settings' env after the user, project and local files'.
		const keepCwd = bash && { env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" } };
		if (cleanup || keepCwd) options.settings = { ...cleanup, ...keepCwd };
		const readTools = bash ? READ_ONLY_TOOLS_WITH_BASH : READ_ONLY_TOOLS;
		if (sandbox) options.sandbox = sandbox.options;
		if (research) {
			const tools = [...readTools, "WebSearch", "WebFetch"];
			options.tools = [...tools, "AskUserQuestion", "Agent"];
			options.agents = { researcher: { ...RESEARCHER, tools, ...(sandboxed && { prompt: RESEARCHER.prompt + RESEARCHER_SANDBOX }) } };
		} else if (!readOnly) options.agents = { implementer: implementerAgent(this.implementer) };
		else {
			options.tools = [...readTools, ...(reviewers ? ["Agent"] : [])];
			if (reviewers) options.agents = { reviewer: !bash ? { ...REVIEWER, tools: READ_ONLY_TOOLS } : sandboxed ? { ...REVIEWER, prompt: REVIEWER.prompt + REVIEWER_SANDBOX } : REVIEWER };
			// A side chat never delegates, whatever its forked history did.
			if (this.opts.side) options.disallowedTools = ["Agent", "Task"];
		}
		if (onFeedback) {
			// A fresh server per query: an SDK server instance is bound to the query that connects it.
			options.mcpServers = { [FEEDBACK_SERVER]: feedbackServer((i, id) => this.submitFeedback(i, this.feedbackCallers.subagentOf(i, id, agents)), listFeedback) };
		}
		if (this.questions) options.mcpServers = { ...options.mcpServers, [QUESTION_SERVER]: this.questions.server() };
		if (waitForPeers || sendToPeer) options.mcpServers = { ...options.mcpServers, [WAIT_SERVER]: sessionsServer({ wait: waitForPeers, signal: waits, onPending: onWaitPending, send: sendToPeer }) };
		if (this.opts.suggestSessions) options.mcpServers = { ...options.mcpServers, [SUGGEST_SERVER]: suggestServer(onSuggest, typeof this.opts.suggestSessions === "object" ? this.opts.suggestSessions.folders : undefined) };

		if (this.opts.notifyUser) options.mcpServers = { ...options.mcpServers, [NOTIFY_SERVER]: notifyServer(onNotify) };

		const preToolUse: NonNullable<NonNullable<Options["hooks"]>["PreToolUse"]> = [];
		// Read-only agents get Bash only to inspect the repository (git diff, log, ...); the hook runs in every mode.
		if (bash) preToolUse.push({ matcher: "Bash", hooks: [readOnlyBashGate(cwd, sandbox)] });
		// The Agent tool also offers built-in and user-defined agents, which may edit files; allow only the reviewer.
		if (reviewers) preToolUse.push({ matcher: "^(Agent|Task)$", hooks: [reviewerOnly] });
		if (research) preToolUse.push({ matcher: "^(Agent|Task)$", hooks: [subagentOnly("researcher")] });
		// Notes which subagent, if any, makes each feedback call (see FeedbackCallers); it decides nothing.
		// A hook, not a bare allowedTools entry, approves the feedback tool: allowedTools would shadow canUseTool
		// (the SDK warns CLAUDE_SDK_CAN_USE_TOOL_SHADOWED), and a hook's allow holds in every permission mode.
		if (onFeedback) preToolUse.push({ matcher: FEEDBACK_TOOL, hooks: [this.feedbackCallers.hook, allowOwnTool] });
		if (onFeedback && listFeedback) preToolUse.push({ matcher: FEEDBACK_LIST_TOOL, hooks: [allowOwnTool] });
		if (this.questions) {
			preToolUse.push({ matcher: QUESTION_TOOL, hooks: [this.questions.hook, allowOwnTool] });
			preToolUse.push({ matcher: CANCEL_QUESTION_TOOL, hooks: [allowOwnTool] });
		}
		if (waitForPeers) preToolUse.push({ matcher: WAIT_TOOL, hooks: [waitHook] });
		if (sendToPeer) preToolUse.push({ matcher: MESSAGE_TOOL, hooks: [messageHook] });
		if (this.opts.suggestSessions) preToolUse.push({ matcher: SUGGEST_TOOL, hooks: [suggestHook] });
		if (this.opts.notifyUser) preToolUse.push({ matcher: NOTIFY_TOOL, hooks: [notifyHook] });
		// Questions go through a PreToolUse hook, which runs in every mode (bypassPermissions never consults
		// canUseTool). The long timeout leaves the user time to answer.
		if (askQuestion) {
			const hook: HookCallback = async (h) => {
				const input = (h as { tool_input?: Record<string, unknown> }).tool_input ?? {};
				const questions = parseQuestions(input);
				const answers = await askQuestion(questions);
				return {
					hookSpecificOutput: answers
						? { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: answerInput(input, questions, answers) }
						: deny("The user dismissed the question."),
				};
			};
			preToolUse.push({ matcher: "AskUserQuestion", hooks: [hook], timeout: 7 * 24 * 3600 });
		}
		if (preToolUse.length) options.hooks = { PreToolUse: preToolUse };
		// Always installed, also in a yolo query: /yolo can be turned off mid-turn (back to auto mode), and on mid-turn.
		const canUseTool: CanUseTool = async (name, input, opts) => {
			if (this.yolo || name === FEEDBACK_TOOL || name === FEEDBACK_LIST_TOOL || name === QUESTION_TOOL || name === CANCEL_QUESTION_TOOL || name === WAIT_TOOL || name === SUGGEST_TOOL || name === NOTIFY_TOOL) return { behavior: "allow", updatedInput: input };
			const answer: PermissionAnswer = askPermission ? await askPermission(permissionRequest(name, input, opts?.agentID, this.agentTypes)) : true;
			if (answer === true) return { behavior: "allow", updatedInput: input };
			return { behavior: "deny", message: typeof answer === "object" ? answer.message : "The user denied this tool call." };
		};
		options.canUseTool = canUseTool;
		if (this.yolo) {
			options.permissionMode = "bypassPermissions";
			options.allowDangerouslySkipPermissions = true;
		} else {
			// Auto mode: a classifier approves safe tool calls; only what it escalates reaches canUseTool.
			options.permissionMode = "auto";
		}
		const final = this.opts.configure?.(options, { idle: false, side: !!this.opts.side }) ?? options;
		agents = final.agents;
		return final;
	}
}

/**
 * Lets read-only agents run the commands isReadOnlyCommand allows without a prompt and denies every other Bash command,
 * or, when Bash is sandboxed, leaves the decision (and a subagent's own $TMPDIR) to the sandbox's check (see
 * ReadOnlySandbox.check).
 */
const readOnlyBashGate =
	(cwd: string, sandbox?: ReadOnlySandbox): HookCallback =>
	async (h) => {
		const { tool_input: input, agent_id: agentId } = h as { tool_input?: { command?: unknown; dangerouslyDisableSandbox?: unknown }; agent_id?: string };
		const result = sandbox
			? sandbox.check(input, agentId)
			: isReadOnlyCommand(String(input?.command ?? ""), cwd)
				? {}
				: { deny: `Read-only agents may run only ${readOnlyCommandPolicy(cwd)}. Use Read, Grep and Glob for everything else.` };
		if ("deny" in result) return { hookSpecificOutput: deny(result.deny) };
		const updated = result.command === undefined ? {} : { updatedInput: { ...input, command: result.command } };
		return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", ...updated } };
	};

/**
 * Denies Agent calls for any subagent type but the given read-only one, and runs that one in the foreground: the agent
 * merges its subagents' reports into its reply, and it has no tool to wait for background ones (several calls in one
 * message still run in parallel). The rewritten input needs an explicit allow to take effect; the subagent is
 * read-only and its own tool calls are still checked. `isolation` is dropped, since the allow would otherwise approve
 * a git worktree (a write) or a remote agent (which always runs in the background) unchecked.
 */
export const subagentOnly =
	(allowed: string): HookCallback =>
	async (h) => {
		const input = (h as { tool_input?: Record<string, unknown> }).tool_input ?? {};
		if (input.subagent_type !== allowed)
			return { hookSpecificOutput: deny(`Only \`${allowed}\` subagents may be spawned here: call Agent with subagent_type "${allowed}".`) };
		const { isolation: _isolation, ...rest } = input;
		return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...rest, run_in_background: false } } };
	};

/** Denies Agent calls for any subagent type but the read-only reviewer. */
export const reviewerOnly = subagentOnly("reviewer");

/** A PreToolUse hook's output denying the call, with the reason the model sees. */
const deny = (reason: string) => ({ hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason });

/** Approves calls to the harness's own MCP tools (feedback, feedback list, questions). */
const allowOwnTool: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });

/** The query's input: user messages we push, each stamped with a uuid so results can be matched to them. */
export class InputStream {
	ended = false;
	private queue: SDKUserMessage[] = [];
	private pending = new Set<string>();
	private wake?: () => void;
	/** Called whenever a cancel withdraws a message (see onCancel). */
	private cancelListeners = new Set<() => void>();
	/** Callbacks for pushed messages the model has not consumed yet, by uuid. */
	private watchers = new Map<string, (delivered: boolean) => void>();

	push(text: string, priority?: SDKUserMessage["priority"], images?: ImageAttachment[], onDelivered?: (delivered: boolean) => void, uuid: UUID = crypto.randomUUID()): string {
		this.pending.add(uuid);
		if (onDelivered) this.watchers.set(uuid, onDelivered);
		this.queue.push({ type: "user", message: { role: "user", content: userContent(text, images) }, parent_tool_use_id: null, uuid, ...(priority && { priority }) });
		this.wake?.();
		return uuid;
	}

	/** Record a result; true when no sent message is left unanswered. The caller ends the stream. */
	answered(uuids: string[] | undefined, queuedTurns = 0, output = false): boolean {
		if (!uuids) {
			// Older CLI without per-result uuids: trust its queue count. While a prompt is unanswered, a result with no
			// model output is not a reply to it but to something the CLI queued ahead of it (a stale background-task
			// notification on resume).
			if (queuedTurns > 0 || this.queue.length || (this.pending.size && !output)) return false;
			this.pending.clear();
		}
		this.consumed(uuids ?? []);
		for (const u of uuids ?? []) this.pending.delete(u);
		if (this.pending.size) return false;
		return true;
	}

	/** Withdraw a pushed message the model has not received: dropped locally if not yet handed to the query, else via
	 *  the query's cancelAsyncMessage. True when withdrawn (its watcher then hears "not delivered"). */
	async cancel(uuid: string, cancelInQuery?: (uuid: string) => Promise<boolean>): Promise<boolean> {
		if (this.ended || !this.watchers.has(uuid)) return false;
		const i = this.queue.findIndex((m) => m.uuid === uuid);
		if (i < 0) {
			if (!this.watchers.has(uuid) || !cancelInQuery) return false;
			const ok = await cancelInQuery(uuid).catch(() => false);
			// The model may have consumed it while the request was in flight.
			if (!ok || !this.watchers.has(uuid)) return false;
		} else this.queue.splice(i, 1);
		this.pending.delete(uuid);
		const cb = this.watchers.get(uuid);
		this.watchers.delete(uuid);
		cb?.(false);
		for (const l of this.cancelListeners) l();
		return true;
	}

	/** Calls `cb` whenever a cancel withdraws a message (pending shrank, so a waiting reader should look again);
	 *  returns the function that unsubscribes it. */
	onCancel(cb: () => void): () => void {
		this.cancelListeners.add(cb);
		return () => this.cancelListeners.delete(cb);
	}

	/** A pushed message has not been answered by a result yet. */
	hasPending(): boolean {
		return this.pending.size > 0;
	}

	/** The model has taken these messages into its turn: report each watched one as delivered, once. */
	consumed(uuids: string[]): void {
		for (const u of uuids) {
			const cb = this.watchers.get(u);
			if (!cb) continue;
			this.watchers.delete(u);
			cb(true);
		}
	}

	/** The run is over; watched messages the model never consumed are reported as not delivered. */
	end(): void {
		this.ended = true;
		for (const cb of this.watchers.values()) cb(false);
		this.watchers.clear();
		this.queue = [];
		this.wake?.();
	}

	async *messages(): AsyncGenerator<SDKUserMessage> {
		while (true) {
			const m = this.queue.shift();
			if (m) yield m;
			else if (this.ended) return;
			else {
				await new Promise<void>((r) => (this.wake = r));
				this.wake = undefined;
			}
		}
	}
}

/** The query's next message, or "settled" when settleMs (if given) passes first. */
export async function nextMessage<T>(it: AsyncIterator<T>, settleMs?: number): Promise<IteratorResult<T> | "settled"> {
	const r = await raceNext(it.next(), settleMs);
	return r === "woken" ? "settled" : r;
}

/** An already started read of the query, or "settled" when settleMs (if given) passes first, or "woken" when the
 *  callback `subscribe` registers is called first (subscribe returns its unsubscribe, called once the race is over).
 *  On "woken" the read is still in flight: pass the same promise again. */
export async function raceNext<T>(next: Promise<IteratorResult<T>>, settleMs?: number, subscribe?: (wake: () => void) => () => void): Promise<IteratorResult<T> | "settled" | "woken"> {
	if (settleMs === undefined && !subscribe) return next;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let unsubscribe: (() => void) | undefined;
	const rivals: Promise<"settled" | "woken">[] = [];
	if (settleMs !== undefined) rivals.push(new Promise<"settled">((r) => (timer = setTimeout(() => r("settled"), settleMs))));
	if (subscribe) rivals.push(new Promise<"woken">((r) => (unsubscribe = subscribe(() => r("woken")))));
	try {
		const r = await Promise.race([next, ...rivals]);
		if (r === "settled") next.catch(() => {}); // the query is closed next; its pending read may reject
		return r;
	} finally {
		clearTimeout(timer);
		unsubscribe?.();
	}
}

/** AskUserQuestion's questions, each with OTHER_OPTION appended (the tool expects the client to offer it). */
export function parseQuestions(input: Record<string, unknown>): Question[] {
	const raw = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : [];
	return raw.map((q) => {
		const options = (Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : [])
			.map((o) => ({ label: str(o.label), description: str(o.description) }))
			.filter((o) => o.label && o.label !== OTHER_OPTION);
		options.push({ label: OTHER_OPTION, description: "Describe your own answer" });
		return { question: str(q.question), header: str(q.header), multiSelect: q.multiSelect === true, options };
	});
}

/** AskUserQuestion's input with the user's answers filled in: question text -> comma-separated answer, where
 *  choosing OTHER_OPTION contributes the description the user typed instead of the word "Other". */
export function answerInput(input: Record<string, unknown>, questions: Question[], answers: QuestionAnswer[]): Record<string, unknown> {
	const out: Record<string, string> = {};
	questions.forEach((q, i) => {
		const a = answers[i] ?? { selected: [] };
		const other = a.other?.trim();
		// Picking "Other" without typing anything leaves nothing to send for it.
		const picked = a.selected.flatMap((l) => (l !== OTHER_OPTION ? [l] : other ? [other] : []));
		// Text typed without picking anything still counts as the "Other" answer.
		if (!picked.length && other) picked.push(other);
		if (!q.multiSelect) picked.splice(1);
		out[q.question] = picked.length ? picked.join(", ") : "[No preference]";
	});
	return { ...input, answers: out };
}

/** The subagent type an Agent (or older Task) call runs, "general-purpose" when it names none; undefined for other tools. */
export function subagentKind(name: string, input: Record<string, unknown>): string | undefined {
	return name === "Agent" || name === "Task" ? str(input.subagent_type) || "general-purpose" : undefined;
}

function toolName(name: string, input: Record<string, unknown>): string {
	const kind = subagentKind(name, input);
	if (kind) return `Agent(${kind})`;
	if (name === FEEDBACK_TOOL) return "Feedback";
	if (name === FEEDBACK_LIST_TOOL) return "List feedback";
	if (name === QUESTION_TOOL) return "Question";
	if (name === CANCEL_QUESTION_TOOL) return "Cancel question";
	if (name === WAIT_TOOL) return WAIT_TOOL_NAME;
	if (name === SUGGEST_TOOL) return "Suggest session";
	if (name === NOTIFY_TOOL) return "Notify user";
	if (name === MESSAGE_TOOL) return "Message session";
	return name;
}

/** Most subagents remembered per map (agent types, Agent calls): the oldest is forgotten first. */
const MAX_REMEMBERED = 500;
function remember<V>(map: Map<string, V>, id: string, value: V): void {
	map.set(id, value);
	if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!);
}

/** The prompt for a tool call that needs the user's approval: `detail` holds the whole input when the summary is
 *  not all of it (the command untruncated, or the input as JSON), and `agent` names the subagent that made the call. */
export function permissionRequest(name: string, input: Record<string, unknown>, agentId: string | undefined, agentTypes: Map<string, string>): PermissionRequest {
	const summary = summarize(name, input);
	const full = typeof input.command === "string" && Object.keys(input).every((k) => k === "command" || k === "description" || k === "timeout") ? input.command : JSON.stringify(input, null, 2);
	return {
		tool: toolName(name, input),
		summary,
		...(full && full !== summary && { detail: full }),
		...(agentId && { agent: { id: agentId, ...(agentTypes.get(agentId) && { type: agentTypes.get(agentId) }) } }),
	};
}

/** Tools whose summary (their file path) is shown relative to the working directory when the file lies inside it. */
const FILE_SUMMARY_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** A tool call's input in one line; a file tool's path is relative to cwd when the file lies inside it. */
function summarize(name: string, input: Record<string, unknown>, cwd?: string): string {
	const key: Record<string, string> = {
		Read: "file_path",
		Edit: "file_path",
		MultiEdit: "file_path",
		Write: "file_path",
		NotebookEdit: "notebook_path",
		Bash: "command",
		Grep: "pattern",
		Glob: "pattern",
		Agent: "description",
		Task: "description",
		WebFetch: "url",
		WebSearch: "query",
		SubagentHandback: "message",
		[FEEDBACK_TOOL]: "title",
		[FEEDBACK_LIST_TOOL]: "query",
		[QUESTION_TOOL]: "question",
		[CANCEL_QUESTION_TOOL]: "id",
		[SUGGEST_TOOL]: "title",
		[NOTIFY_TOOL]: "title",
	};
	let s = key[name] ? str(input[key[name]]) : "";
	if (name === SUGGEST_TOOL && !s) s = str(input.prompt);
	if (name === NOTIFY_TOOL && !s) s = str(input.message);
	if (FILE_SUMMARY_TOOLS.has(name) && s) s = relativePath(s, cwd);
	if (name === "Grep" && s) {
		const scope = [input.glob, input.type, input.path].map(str).filter(Boolean).join(" ");
		if (scope) s = `${s} in ${scope}`;
	}
	if (name === "ScheduleWakeup") {
		if (input.stop === true) return "Stop loop";
		const delay = typeof input.delaySeconds === "number" && Number.isFinite(input.delaySeconds) ? `In ${formatSeconds(wakeupDelay(input.delaySeconds))}` : "";
		return oneLineSummary([delay, str(input.reason)].filter(Boolean).join(": "));
	}
	// ListAgents has no summary of its own (its cursor is no title); the result supplies one.
	if (name === "ListAgents") return str(input.cursor) ? "next page" : "";
	if (isTaskStopTool(name)) return taskStopSummary({ taskId: str(input.task_id) || str(input.shell_id) });
	if (!s) s = Object.values(input).map(str).find(Boolean) ?? "";
	return oneLineSummary(s);
}

/** `s` on one line (whitespace collapsed), cut to 100 characters. */
function oneLineSummary(s: string): string {
	s = s.replace(/\s+/g, " ").trim();
	return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function noticeFor(msg: Extract<SDKMessage, { type: "system" }>): string | undefined {
	switch (msg.subtype) {
		case "api_retry":
			return `API error (${msg.error_status ?? msg.error}), retrying in ${Math.round(msg.retry_delay_ms / 1000)}s (attempt ${msg.attempt}/${msg.max_retries})`;
		case "model_refusal_fallback":
		case "model_refusal_no_fallback":
			return msg.content;
		case "compact_boundary":
			return "Conversation compacted";
		case "informational":
			return msg.level === "warning" ? msg.content : undefined;
		default:
			return undefined;
	}
}

/** A user message's content: plain text, or base64 image blocks followed by the text. */
export function userContent(text: string, images?: ImageAttachment[]): SDKUserMessage["message"]["content"] {
	if (!images?.length) return text;
	return [
		...images.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } })),
		...(text ? [{ type: "text" as const, text }] : []),
	];
}

/** Base64 images inside a tool result's content blocks. */
export function resultImages(content: unknown): { mimeType: string; data: string }[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((b) => {
		const src = b?.type === "image" ? b.source : undefined;
		return src?.type === "base64" && typeof src.data === "string" ? [{ mimeType: String(src.media_type), data: src.data }] : [];
	});
}

/** A SendMessage call's recipient and message text; undefined for any other tool. */
export function agentMessage(name: string, input: Record<string, unknown>): { to: string; text: string } | undefined {
	if (name !== "SendMessage") return undefined;
	const raw = input.message ?? input.content ?? input.text;
	const text = typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw, null, 2);
	return { to: str(input.to) || str(input.recipient) || "agent", text: text.trim() };
}

/** The SDK's tool result for an Agent call that runs on in the background: started async, or a foreground subagent
 *  moved there while it waits at a permission prompt. Internal metadata, never a report. */
const ASYNC_LAUNCH = /^\s*(?:Async agent launched successfully|The agent has not finished\. It is waiting for the user to answer a permission request)\b/;

/** An Agent/Task tool result, split into the report proper and its footer. delivered: the report itself
 *  was handed back separately (SubagentHandback) and this result only points at it. launched: the subagent was
 *  running on in the background and this result is only the SDK's notice of that (no report yet). */
export function parseAgentResult(text: string): { report: string; agentId?: string; delivered: boolean; launched?: true } {
	const agentId = /^agentId: (\S+)/m.exec(text)?.[1];
	if (ASYNC_LAUNCH.test(text)) return { report: "", agentId, delivered: false, launched: true };
	let body = text.replace(/<usage>[\s\S]*?<\/usage>/g, "").replace(/^agentId: .*$/m, "");
	const delivered = DELIVERED_NOTE.test(body);
	if (delivered) body = body.replace(/^.*report was delivered to you as a message from.*$/m, "");
	return { report: body.trim(), agentId, delivered };
}

/** A subagent hand-back injected into the parent's stream ("[Subagent hand-back] ... The report follows:"
 *  then the indented report), from the agent named in its from="..." attribute. */
export function parseHandback(text: string): { agentId: string; report: string } | undefined {
	if (!text.includes("[Subagent hand-back]")) return undefined;
	const agentId = /from="([^"]+)"/.exec(text)?.[1];
	const at = text.indexOf("The report follows:");
	if (!agentId || at < 0) return undefined;
	let rest = text.slice(at + "The report follows:".length).replace(/^[^\n]*\n/, "");
	rest = rest.replace(/(?:\s*<\/[\w-]+>)+\s*$/, ""); // closing wrapper tag(s)
	return { agentId, report: dedent(rest).trim() };
}

function dedent(text: string): string {
	const lines = text.split("\n");
	const indents = lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length);
	const n = indents.length ? Math.min(...indents) : 0;
	return lines.map((l) => l.slice(Math.min(n, /^[ \t]*/.exec(l)![0].length))).join("\n");
}

/** What a subagent call runs on, as far as known when it starts. model: the call's own `model`, else its agent
 *  definition's (unless "inherit"), else the session's for a defined-but-inheriting type or a fork; unknown for other
 *  built-in types and while the session runs on the "default" alias (both until the subagent's replies report it).
 *  effort: the call's own, else the definition's, else the session's. A fork ignores the call's model and effort. */
export function subagentLaunch(agents: Options["agents"], type: string, input: Record<string, unknown>, sessionModel: string | undefined, sessionEffort: Effort | undefined): { model?: string; effort?: Effort } {
	const def = agents?.[type];
	const fork = type === "fork";
	const callEffort = !fork && (EFFORTS as readonly unknown[]).includes(input.effort) ? (input.effort as Effort) : undefined;
	const defModel = typeof def?.model === "string" && def.model !== "inherit" ? def.model : undefined;
	const inherited = def || fork ? sessionModel : undefined;
	const model = (!fork && str(input.model)) || defModel || (inherited !== "default" ? inherited : undefined);
	const effort = callEffort ?? (typeof def?.effort === "string" ? (def.effort as Effort) : sessionEffort);
	return { ...(model && { model }), ...(effort && { effort }) };
}

/** A subagent's own context event (parentId: its Agent tool call), or undefined if unknown or unchanged since last. */
export function subagentContext(parentId: string, model: string | undefined, usage: Parameters<typeof contextUsed>[0], last: Map<string, number>, effort?: Effort): Extract<AgentEvent, { type: "context" }> | undefined {
	const used = contextUsed(usage);
	if (!used || last.get(parentId) === used) return undefined;
	last.set(parentId, used);
	const tokens = contextTokens(usage);
	return { type: "context", parentId, ...(model && { model }), ...(effort && { effort }), used, size: contextWindow(model ?? ""), ...(tokens && { tokens }) };
}

/** What fills the context window by category, from the SDK's /context data (cheap "summary" detail); undefined if unavailable. */
async function contextCategories(q: Query): Promise<ContextCategory[] | undefined> {
	try {
		const pending = q.getContextUsage({ detail: "summary" });
		// Never hold up the turn's end on it.
		pending.catch(() => {});
		const r = await Promise.race([pending, Bun.sleep(2000).then(() => undefined)]);
		const rows = r?.categories?.filter((c) => c.kind === "used" && c.tokens > 0).map(({ name, tokens }) => ({ name, tokens }));
		return rows?.length ? rows : undefined;
	} catch {
		return undefined;
	}
}
