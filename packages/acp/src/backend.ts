// Agent Client Protocol client driving Google Antigravity through agy's built-in ACP server (`agy acp`, agy 1.5.5+),
// or any ACP agent given by $OUROBOROS_ACP_CMD.

import { isReadOnlyCommand, readOnlyCommandPolicy } from "@get-ouroboros/ouroboros-core";
import { AgyTaskTracker } from "./agyTasks.ts";
import { scheduleSummary } from "@get-ouroboros/ouroboros-protocol/schedule";
import { agyToolJson, agyToolOutput, toolInput, toolOutput } from "@get-ouroboros/ouroboros-core";
import { homedir } from "node:os";
import { isModelUnavailable } from "@get-ouroboros/ouroboros-core";
import { type AcpAgent, agySandboxAvailable, mcpHosts, wrapAgy } from "./sandbox.ts";
import {
	client,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	RequestError,
	type ClientConnection,
	type ContentBlock,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type McpServer,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionConfigSelectOption,
	type SessionNotification,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { Subprocess } from "bun";
import type { AgentEvent, Backend, BackendOptions, Effort, ImageAttachment, ModelInfo, Role, Question, QuestionAnswer, TurnResult } from "@get-ouroboros/ouroboros-protocol/types";
import { OTHER_OPTION } from "@get-ouroboros/ouroboros-protocol/types";
import { inputPath, parseAgyEffort, reachesGoogleOnly, relativePath } from "@get-ouroboros/ouroboros-protocol/types";
import { isLimitError, isLimitSentence, parseAgyUsage, type Usage } from "@get-ouroboros/ouroboros-protocol/usage";

/** How long to wait for a model list the server discovers after session/new. */
const MODEL_WAIT_MS = 5000;

/** Timings for stuck agy turns (tests lower these). */
const noop = () => {};

/** How a read-only agy is sandboxed: replaceable in tests. */
export const acpSandbox: { available: () => boolean; wrap: typeof wrapAgy } = { available: agySandboxAvailable, wrap: wrapAgy };

export const acpTimings = { killGraceMs: 5000, idleFinishMs: 180_000, watchdogMs: 15_000, inactivityMs: 15 * 60_000, toolInactivityMs: 60 * 60_000 };

const IDLE_NOTICE = "agy went quiet for 3 minutes after replying; ending its turn with that reply";
const RESTART_NOTICE = "The previous agy turn could not be stopped, so agy was restarted and the conversation was resumed.";
const GOOGLE_PLAN = "google-ai-plan";
const OPENCODE_EFFORTS = ["low", "medium", "high", "xhigh"];
const OLD_AGY = "Ouroboros needs agy 1.5.5 or newer (run `agy update`).";

/** The ACP agent a model id runs under: ids `opencode:<provider>/<model>[-effort]` run under `opencode acp`. */
export type { AcpAgent };
const OPENCODE_PREFIX = "opencode:";
export const agentOf = (model: string): AcpAgent => (model.startsWith(OPENCODE_PREFIX) ? "opencode" : "agy");
/** The id the agent itself knows the model by. */
const agentModel = (model: string) => (agentOf(model) === "opencode" ? model.slice(OPENCODE_PREFIX.length) : model);

/**
 * A fallback entry as a model id, relative to the model it replaces: `opencode:<provider>` (no `/`) is that model run
 * through the provider (`gemini-4-neon-high` -> `opencode:google-ai-plan/gemini-4-neon-high`); anything else is itself.
 */
export function resolveFallback(entry: string, current: string): string {
	if (!entry.startsWith(OPENCODE_PREFIX) || entry.includes("/")) return entry;
	const model = agentModel(current);
	return `${entry}/${model.slice(model.indexOf("/") + 1)}`;
}

/** An error line agy writes for a model that is unavailable rather than out of quota. */
const AGY_UNAVAILABLE = /^⚠\uFE0F?\s*(NOT_FOUND|UNAVAILABLE|PERMISSION_DENIED)\b/m;

/** Whether an error means the model's quota or rate limit is used up (agy writes `RESOURCE_EXHAUSTED (code 429)`),
 *  so the same request would fail again until the allowance resets. */
export function isQuotaExhausted(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return isLimitError(msg) || /\(code 429\)|\b429\b[^\n]*\b(error|too many|exhaust|quota|rate)|\b(quota|exhausted)\b/i.test(msg);
}

/** Whether a failure means this model can't serve us now (quota used up, or unavailable), so a fallback may. */
export function isFallbackWorthy(text: string): boolean {
	return isQuotaExhausted(text) || isModelUnavailable(text) || AGY_UNAVAILABLE.test(text);
}

interface Turn {
	onEvent: (e: AgentEvent) => void;
	text: string;
	/** A tool call arrived since the last text chunk. */
	afterTool: boolean;
	cancelled: boolean;
	/** Resolves send() early with this result (interrupt, idle finish). */
	end: (result: TurnResult) => void;
	/** Rejects send() early with this error (inactivity). */
	fail: (error: Error) => void;
	/** send() has returned; later events are dropped. */
	ended: boolean;
	/** The turn's work promise has settled. */
	settled: boolean;
	lastActivity: number;
	last: "text" | "other";
	/** While the turn's session/prompt requests are in flight: the session, its connection and the latest request.
	 *  agy hands its running turn to the newest request (the earlier ones resolve at once), so the turn's result is
	 *  the latest one's. */
	active?: { sessionId: string; conn: ClientConnection; request: Promise<PromptResponse> };
	/** kind: the call's ACP kind, kept because later updates may omit it. */
	tools: Map<string, { name: string; summary: string; done: boolean; kind?: ToolCallUpdate["kind"]; scheduled?: boolean; mcp?: boolean }>;
	/** Tool calls since the last text, summarised as one tool-summary event when text resumes or the turn ends. */
	batch: { id: string; kind?: string }[];
	/** Plan documents agy wrote outside the project during this turn (plan mode does that). */
	planFiles: Set<string>;
	/** Requests agy sent to us (permission, elicitation) that are still unanswered; agy is waiting on the user then. */
	openRequests: number;
	/** Resolve the open requests as cancelled (interrupt, inactivity). */
	cancelWaiters: Set<() => void>;
	/** Calls a read-only agent was refused since its last prompt. agy ends its turn at once on a refusal, so the
	 *  turn continues with a prompt that explains the refusal. */
	denied: string[];
	/** Steers sent as prompt requests, kept across attempts so a retry on another model still carries the taken ones. */
	steers: Steer[];
	/** Bumped by every session update and every steer sent, so a refused steer can tell whether anything else
	 *  touched the message state since it was sent. */
	marks: number;
	/** Steers waiting for agy to stop asking us something before they are sent. */
	held: Steer[];
}

/** A mid-turn user message sent to agy as a further session/prompt request. */
interface Steer {
	text: string;
	images?: ImageAttachment[];
	delivered: PromiseWithResolvers<boolean>;
	/** agy took it (its delivered resolved true). */
	taken?: boolean;
}

/** How many times one turn is continued after read-only refusals. */
const MAX_DENIAL_FOLLOWUPS = 3;

/** The follow-up prompt after read-only refusals: agy stops on a refusal, Claude gets the reason and goes on. */
function deniedPrompt(denied: string[], cwd: string, sandboxed: boolean, github: boolean): string {
	const sandbox = github
		? "cannot write the project; it can read from GitHub (gh, git fetch, the GitHub API) but nothing can be written there, and other network access is blocked"
		: "cannot write the project or reach the network";
	const rules = sandboxed
		? `as a read-only reviewer you may read and search files and run any command, but you may not edit files, and commands run in a sandbox that ${sandbox} (a test run that needs a cache outside the temp directory may fail)`
		: `as a read-only reviewer you may only read and search files and run ${readOnlyCommandPolicy(cwd)}; you may not edit files or run other commands`;
	return `Ouroboros refused ${denied.map((d) => `\`${d}\``).join(", ")}: ${rules}. Do not retry or work around this. Continue with what you can do and finish your answer in the chat.`;
}

/** Plan mode pushes agy to put its answer in a plan document; the reader of a read-only agent is the chat. */
const CHAT_ONLY = `Write your complete answer in your chat reply. Do not create a plan document, implementation plan, walkthrough or any other file, and do not ask for approval of a plan: nobody reads those files, only your chat reply is seen.`;

const PLAN_FILE = /[\\/]antigravity-cli[\\/]brain[\\/].*\.md$/;

export type { McpServer };

/** Options of the agy backend: the base ones plus what a host app supplies. */
export interface AcpBackendOptions extends BackendOptions {
	/** The host's system prompt, read when a conversation starts (session/new). */
	instructions?: string | (() => string);
	/** MCP servers for the agent, read at each session/new, session/resume and session/load. */
	mcpServers?: McpServer[] | (() => McpServer[]);
}

/** agy's `call_mcp_tool`: the server and tool it names, shown under the Claude naming `mcp__<server>__<tool>`. */
function mcpCall(rawInput: unknown): { name: string; server: string; args: unknown } | undefined {
	if (!rawInput || typeof rawInput !== "object") return undefined;
	const r = rawInput as Record<string, unknown>;
	if (typeof r.ServerName !== "string" || typeof r.ToolName !== "string" || !r.ServerName || !r.ToolName) return undefined;
	return { name: `mcp__${r.ServerName}__${r.ToolName}`, server: r.ServerName, args: r.Arguments ?? {} };
}

/** First string value of a tool's arguments, as the summary (as for Claude's tools without a summary key). */
function mcpSummary(args: unknown): string | undefined {
	const first = args && typeof args === "object" ? Object.values(args).find((v) => typeof v === "string" && v.trim()) : undefined;
	if (typeof first !== "string") return undefined;
	const s = first.replace(/\s+/g, " ").trim();
	return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

export class AcpBackend implements Backend {
	readonly kind = "agy" as const;
	readonly role: Role;
	private model: string;
	/** Models to try, in order, when the current one is out of quota or unavailable. */
	private fallbacks: string[];
	private proc?: Subprocess<"pipe", "pipe", "inherit" | "ignore">;
	/** Whether the running agy is inside the OS sandbox (read-only agents where the platform has one). */
	private sandboxed = false;
	/** Whether that sandbox lets agy read GitHub. */
	private githubReadable = false;
	/** Whether proc is a wrapper with agy among its descendants (the Linux sandbox) rather than agy itself. */
	private wrapped = false;
	/** Counts dropped connections, so a start() that was waiting on the sandbox knows it was closed meanwhile. */
	private drops = 0;
	private conn?: Promise<ClientConnection>;
	private session?: Promise<string>;
	private sessionId?: string;
	private options: SessionConfigOption[] = [];
	/** agy's background shell commands, which outlive the turn that started them. */
	private agyTasks = new AgyTaskTracker(() => this.sessionId);
	private optionsChanged = () => {};
	private waitedForModels = false;
	private turn?: Turn;
	/** The turn whose session/prompt is in flight; session updates belong to it. */
	private live?: Turn;
	private restartNote?: string;
	/** Models from session/new (or load/resume): full ids, with the effort suffix. */
	private availableModels?: { modelId: string; name: string }[];
	/** Tail of this backend's own turns: a new turn waits for the previous one to really settle. */
	private turns: Promise<void> = Promise.resolve();
	/** Session to load/resume on the first ensureSession(), from --resume. */
	private resumeId?: string;
	private canResume = false;
	/** promptCapabilities.image from initialize. */
	private canImage = false;
	private canLoad = false;
	/** agentCapabilities._meta.antigravity.systemPrompt.append: session/new takes the system prompt as meta. */
	private canSystemPrompt = false;
	private mcpCaps: { http: boolean; sse: boolean } = { http: false, sse: false };
	/** MCP servers already reported as unusable on this connection. */
	private mcpNoticed = new Set<string>();
	/** Names of the host's MCP servers the current session was given (those the agent can use): their calls are the
	 *  host's own tools, which a read-only agent may run. */
	private hostMcp = new Set<string>();
	/** Instructions for an agent without the system prompt meta: the first prompt of this session carries them. */
	private pendingInstructions?: { sessionId: string; text: string };
	/** YOLO, read at each permission request (see Backend.setYolo); read-only still wins. */
	private yolo: boolean;

	constructor(private readonly opts: AcpBackendOptions) {
		this.role = opts.role;
		this.yolo = !!opts.yolo;
		this.model = opts.model;
		this.fallbacks = [...(opts.fallbackModels ?? [])];
		this.resumeId = opts.resumeSessionId;
	}

	setYolo(on: boolean) {
		this.yolo = on;
	}

	/** The running agent's name, for messages. */
	private get agentName(): AcpAgent {
		return agentOf(this.model);
	}

	usage(): Promise<Usage | undefined> {
		// agy's usage describes agy's quota, which OpenCode does not draw on.
		return this.agentName === "agy" ? agyUsage(this.model) : Promise.resolve(undefined);
	}

	getModel(): string {
		return this.model;
	}

	async setModel(id: string): Promise<void> {
		await this.switchModel(id);
		this.fallbacks = []; // an explicitly chosen model gets no fallback chain
	}

	/**
	 * Moves to model `id`. Another agent means a new process and a new conversation (validated at once, by starting
	 * it); the same agent keeps its session. A failure leaves the previous model and its conversation in place.
	 */
	private async switchModel(id: string): Promise<void> {
		const prev = this.model;
		const prevSession = this.sessionId ?? this.resumeId;
		const crossing = agentOf(id) !== agentOf(prev);
		this.model = id;
		try {
			if (crossing) {
				// Another agent can't continue this conversation (nor resume the old agent's).
				await this.stopProcess();
				await this.ensureSession();
				this.opts.onNewConversation?.();
			} else if (this.session) await this.applyConfig(await this.session);
		} catch (e) {
			this.model = prev;
			if (crossing) {
				await this.stopProcess();
				// The next session picks the previous agent's conversation up again.
				this.resumeId = prevSession;
			}
			throw e;
		}
	}

	/** Ends the running agent and forgets its session without telling onSessionId, so the next session starts afresh
	 *  (under the current model's agent). */
	private async stopProcess(): Promise<void> {
		await this.close();
		this.resumeId = undefined;
		this.restartNote = undefined;
		this.availableModels = undefined;
	}

	getEffort(): Effort | undefined {
		return parseAgyEffort(this.model)?.effort;
	}

	/** agy encodes effort as a model id suffix, so this switches to the sibling model id. */
	async setEffort(effort: Effort): Promise<void> {
		const parsed = parseAgyEffort(this.model);
		if (!parsed) throw new Error(`agy model "${this.model}" has no effort suffix in its model id (e.g. gemini-4-neon-high)`);
		if (parsed.effort !== effort) await this.setModel(`${parsed.base}-${effort}`);
	}

	/** agy's models followed by every OpenCode model (as `opencode:` ids), whichever agent is running. */
	async listModels(): Promise<ModelInfo[]> {
		await this.ensureSession();
		const underOpenCode = this.agentName === "opencode";
		// The CLI listing needs no session, so it runs alongside the agy one.
		const cliIds = underOpenCode ? undefined : openCodeCliModels().catch(() => [] as string[]);
		let agy: ModelInfo[];
		if (underOpenCode) agy = await agyModels().catch(() => []);
		else if (this.availableModels?.length) agy = this.availableModels.map((m) => ({ id: m.modelId, name: m.name }));
		else {
			const opt = await this.modelOption();
			agy = opt ? choices(opt).map((o) => ({ id: o.value, name: o.name })) : await agyModels().catch(() => []);
		}
		let ids: string[];
		if (cliIds) ids = await cliIds;
		else {
			const opt = await this.modelOption();
			// Some entries come without a value; they cannot be selected.
			ids = (opt ? choices(opt) : []).map((o) => o.value).filter((v): v is string => typeof v === "string" && v.includes("/"));
		}
		const all = [...agy, ...openCodeModelInfos(ids)];
		if (!all.some((m) => m.id === this.model)) all.push({ id: this.model, name: this.model });
		return all;
	}

	async supportsImages(): Promise<boolean> {
		await this.connect();
		return this.canImage;
	}

	async send(prompt: string, onEvent: (e: AgentEvent) => void, images?: ImageAttachment[]): Promise<TurnResult> {
		// The turn exists from the start, so interrupt() works while it waits for the connection or the
		// session (agy can take a while to start).
		const ended = Promise.withResolvers<TurnResult>();
		// Events that arrive after send() returned belong to no turn the caller still tracks.
		const emit = (e: AgentEvent) => void (turn.ended || onEvent(e));
		this.agyTasks.setEmit(onEvent);
		const turn: Turn = {
			onEvent: emit,
			text: "",
			afterTool: false,
			cancelled: false,
			end: (result) => {
				if (turn.ended) return;
				turn.ended = true;
				ended.resolve(result);
			},
			fail: (error) => {
				if (turn.ended) return;
				turn.ended = true;
				ended.reject(error);
			},
			ended: false,
			settled: false,
			lastActivity: Date.now(),
			last: "other",
			tools: new Map(),
			batch: [],
			planFiles: new Set(),
			openRequests: 0,
			cancelWaiters: new Set(),
			denied: [],
			steers: [],
			held: [],
			marks: 0,
		};
		this.turn = turn;
		const own = this.turns;
		const work = (async () => {
			try {
				await own;
				// A stuck previous turn restarts agy only once it is killed.
				if (this.restartNote) {
					emit({ type: "notice", text: this.restartNote });
					this.restartNote = undefined;
				}
				return await this.runWithFallbacks(turn, prompt, images);
			} finally {
				turn.settled = true;
				turn.ended = true;
				if (this.turn === turn) this.turn = undefined;
			}
		})();
		// The queue moves on only once this turn's work has really settled, even if send() returned early.
		// forceStop() makes sure it does settle.
		this.turns = work.then(
			() => {},
			() => {},
		);
		return Promise.race([work, ended.promise]);
	}

	/** One attempt at the turn, retrying agy's transient "unknown model" failure. */
	private async attempt(turn: Turn, prompt: string, images?: ImageAttachment[]): Promise<TurnResult> {
		// agy rejects every model id as unknown when its model catalog fetch times out; retry.
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.runTurn(turn, prompt, images);
			} catch (e) {
				if (attempt >= 3 || turn.cancelled || turn.text || !UNKNOWN_MODEL.test(errorText(e))) throw e;
				await Bun.sleep(1000 * attempt);
			}
		}
	}

	/**
	 * Runs the turn; when it fails before any real output because the model is out of quota or unavailable, moves to
	 * the next fallback model (a new conversation when that is another agent) and runs it again. Hops are sticky. A
	 * fallback that fails in any way before output is skipped; with the chain used up, the original failure is surfaced.
	 */
	private async runWithFallbacks(turn: Turn, prompt: string, images?: ImageAttachment[]): Promise<TurnResult> {
		const original = this.model;
		let originalSession = this.sessionId ?? this.resumeId;
		const chain = [...this.fallbacks];
		const tried = new Set([original]);
		const stopped = (): TurnResult => ({ text: turn.text, stopReason: "cancelled" });
		let first: Outcome | undefined;
		for (;;) {
			let outcome: Outcome;
			try {
				outcome = { ok: true, result: await this.attempt(turn, prompt, images) };
			} catch (error) {
				outcome = { ok: false, error };
			}
			if (!first) originalSession = this.sessionId ?? originalSession;
			const reason = outcome.ok ? (outcome.result.stopReason === "error" ? errorLine(turn.text) : undefined) : errorText(outcome.error);
			// Only a turn that failed without producing anything, and was not stopped, can be run again elsewhere.
			if (reason === undefined || turn.cancelled || turn.ended || producedOutput(turn)) return surface(outcome);
			if (!first && !isFallbackWorthy(reason)) return surface(outcome);
			first ??= outcome;
			const from = this.model;
			let hopped = false;
			while (!hopped && this.fallbacks.length && !turn.cancelled && !turn.ended) {
				const to = resolveFallback(this.fallbacks.shift() ?? "", from);
				if (tried.has(to)) continue;
				tried.add(to);
				hopped = await this.hopTo(turn, from, to, reason);
			}
			if (turn.cancelled || turn.ended) {
				// Stopped before any hop took: the chain stays whole for later turns.
				if (this.model === original) this.fallbacks = chain;
				return stopped();
			}
			if (!hopped) {
				// Nothing left to try: back to the model the user chose and its conversation, whose failure is the answer.
				this.fallbacks = chain;
				if (agentOf(this.model) !== agentOf(original)) {
					await this.stopProcess();
					this.resumeId = originalSession;
					this.opts.onSessionId?.(originalSession);
				}
				// The same agent keeps its live session; the next turn applies the original model to it.
				this.model = original;
				return surface(first);
			}
			resetTurn(turn);
		}
	}

	/** Switches to a fallback model, telling the user. False when it could not be started. */
	private async hopTo(turn: Turn, from: string, to: string, reason: string): Promise<boolean> {
		const why = reason.replace(WARNING_SIGN, "").replace(/\s+/g, " ").slice(0, 120);
		const crossing = agentOf(to) !== agentOf(from);
		turn.onEvent({ type: "notice", text: `${agentOf(from)}: ${agentModel(from)} ${isQuotaExhausted(reason) ? "is out of quota" : "is unavailable"} (${why}); falling back to ${to}${crossing ? " (new conversation: the earlier context does not carry over)" : ""}` });
		if (turn.cancelled || turn.ended) return false;
		try {
			await this.switchModel(to);
			return true;
		} catch (e) {
			turn.onEvent({ type: "notice", text: `Could not switch to ${to}: ${errorText(e)}` });
			return false;
		}
	}

	private async runTurn(turn: Turn, prompt: string, images?: ImageAttachment[]): Promise<TurnResult> {
		// Steers agy took during an earlier attempt go with the prompt (a retry or fallback starts the turn over).
		// Ones it never took were reported undelivered, so the user resends them if they want.
		const taken = turn.steers.filter((s) => s.taken);
		if (taken.length) {
			prompt = [prompt, ...taken.map((s) => s.text)].join("\n\n");
			images = [...(images ?? []), ...taken.flatMap((s) => s.images ?? [])];
		}
		const stopped = () => ({ text: turn.text, stopReason: "cancelled" });
		if (turn.cancelled) return stopped();
		if (images?.length && !(await this.supportsImages())) throw new Error("agy: this agent does not accept images (promptCapabilities.image is off)");
		const sessionId = await this.ensureSession();
		if (turn.cancelled) return stopped();
		await this.applyConfig(sessionId);
		const conn = await this.connect();
		if (turn.cancelled) return stopped();
		const proc = this.proc;
		let watchdog: ReturnType<typeof setInterval> | undefined;
		const instructions = this.pendingInstructions?.sessionId === sessionId ? this.pendingInstructions : undefined;
		try {
			const active = (turn.active = { sessionId, conn, request: conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: this.promptBlocks(prompt, images, instructions?.text) }) });
			active.request.catch(noop);
			// Delivered once the request resolves; a rejected one leaves them for the retry.
			if (instructions) void active.request.then(() => this.pendingInstructions === instructions && (this.pendingInstructions = undefined), noop);
			turn.lastActivity = Date.now();
			this.live = turn;
			watchdog = setInterval(() => {
					if (this.opts.readOnly) this.checkIdle(turn);
					this.checkInactive(turn);
				}, acpTimings.watchdogMs);
			let res = await latest(turn);
			for (let n = 0; n < MAX_DENIAL_FOLLOWUPS && turn.denied.length && res.stopReason === "end_turn" && !turn.cancelled && !turn.ended; n++) {
				const text = deniedPrompt(turn.denied.splice(0), this.opts.cwd, this.sandboxed, this.githubReadable);
				turn.lastActivity = Date.now();
				// The reply to the follow-up is a new message, even when no tool call came in between.
				turn.afterTool = true;
				active.request = conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
				active.request.catch(noop);
				res = await latest(turn);
			}
			// The request chain is over: a steer from now on would start a turn of its own.
			turn.active = undefined;
			const result: TurnResult = turn.ended ? { text: turn.text, stopReason: "end_turn" } : await this.settle(turn);
			if (turn.cancelled) return stopped();
			return res.stopReason === "end_turn" ? result : { text: turn.text, stopReason: res.stopReason };
		} catch (e) {
			if (turn.cancelled) return stopped();
			// A closed connection usually means the server died; report its exit code instead.
			const code = conn.signal.aborted && proc ? await Promise.race([proc.exited, Bun.sleep(500)]) : undefined;
			throw new Error(typeof code === "number" ? `${this.agentName}: ACP server exited with code ${code}` : `${this.agentName}: ${errorText(e)}`, { cause: e });
		} finally {
			clearInterval(watchdog);
			turn.active = undefined;
			dropSteers(turn);
			if (this.live === turn) this.live = undefined;
		}
	}

	/** The prompt's content blocks: the host's instructions (first prompt only), images, then the text. */
	private promptBlocks(text: string, images?: ImageAttachment[], instructions?: string): ContentBlock[] {
		const blocks: ContentBlock[] = instructions ? [{ type: "text", text: `Instructions from the app hosting this conversation (follow them as your system instructions):\n\n${instructions}` }] : [];
		blocks.push(...(images ?? []).map((img): ContentBlock => ({ type: "image", mimeType: img.mimeType, data: img.data })));
		blocks.push({ type: "text", text: this.opts.readOnly ? `${text}\n\n${CHAT_ONLY}` : text });
		return blocks;
	}

	/**
	 * Mid-turn message. agy hands its running turn over to a newer session/prompt on the same session (the earlier
	 * request resolves at once, the new one when agy is done), so a steer is just another prompt request. Other
	 * agents' behaviour is unverified, so they queue the message for the next prompt (false).
	 */
	async steer(text: string, images?: ImageAttachment[]): Promise<false | { delivered: Promise<boolean>; cancel?: () => Promise<boolean> }> {
		const turn = this.live;
		if (this.agentName !== "agy" || !turn?.active || turn.cancelled || turn.ended) return false;
		if (images?.length && !this.canImage) return false;
		const steer: Steer = { text, images, delivered: Promise.withResolvers<boolean>() };
		// agy waiting on one of our requests (permission, question) is not taking input: send once it is answered.
		// Behind steers already held too, so they keep their order.
		if (turn.openRequests > 0 || turn.held.length) {
			turn.held.push(steer);
			// Withdrawable only while still held back: once sent, agy has the message.
			const cancel = async () => {
				const i = turn.held.indexOf(steer);
				if (i < 0) return false;
				turn.held.splice(i, 1);
				steer.delivered.resolve(false);
				return true;
			};
			return { delivered: steer.delivered.promise, cancel };
		}
		this.sendSteer(turn, steer);
		return { delivered: steer.delivered.promise };
	}

	private sendSteer(turn: Turn, steer: Steer): void {
		const active = turn.active;
		if (!active) return void steer.delivered.resolve(false);
		const prev = active.request;
		turn.lastActivity = Date.now();
		turn.steers.push(steer);
		let refused = false;
		let prevSettled = false;
		// What agy writes next is a new message, and what it wrote before is not the final reply. Set now, as the
		// reply's chunks can arrive before the previous request's response does; a refusal puts it back.
		const before = { afterTool: turn.afterTool, last: turn.last };
		turn.afterTool = true;
		turn.last = "other";
		const mark = ++turn.marks;
		const take = () => {
			if (refused || steer.taken !== undefined) return;
			steer.taken = !turn.cancelled;
			steer.delivered.resolve(steer.taken);
		};
		const raw = active.conn.agent.request(methods.agent.session.prompt, { sessionId: active.sessionId, prompt: this.promptBlocks(steer.text, steer.images) });
		// An agent that takes the steer ends the previous request; one that refuses concurrent prompts rejects it
		// while the previous one is still running, and the turn carries on on that one as if nothing happened.
		active.request = (async () => {
			try {
				const res = await raw;
				take();
				return res;
			} catch (e) {
				steer.delivered.resolve(false);
				if (prevSettled) throw e;
				refused = true;
				if (turn.marks === mark) ({ afterTool: turn.afterTool, last: turn.last } = before);
				turn.steers.splice(turn.steers.indexOf(steer), 1);
				return await prev;
			}
		})();
		active.request.catch(noop);
		// The previous request ending (even in error, if this one is still running) means agy moved on to this one.
		void prev.then(() => {
			prevSettled = true;
			take();
		}, () => {
			prevSettled = true;
		});
	}

	/** Sends the steers held back while agy was asking, once nothing is open (or drops them when the turn is over). */
	private flushHeld(turn: Turn): void {
		if (turn.openRequests > 0 || !turn.held.length) return;
		const held = turn.held.splice(0);
		for (const steer of held) {
			if (turn.cancelled || turn.ended || !turn.active) steer.delivered.resolve(false);
			else this.sendSteer(turn, steer);
		}
	}

	async interrupt(): Promise<void> {
		const turn = this.turn;
		if (!turn || turn.cancelled) return;
		turn.cancelled = true;
		dropSteers(turn);
		for (const cancel of turn.cancelWaiters) cancel();
		this.flushToolSummary(turn);
		turn.end({ text: turn.text, stopReason: "cancelled" });
		// Before the prompt is sent, runTurn sees the flag and returns; once sent, ask the agent to cancel.
		// The session stays open, so the next send() continues the same conversation.
		this.forceStop(turn);
	}

	/** Idle finish for read-only turns: agy replied, then went silent without ending its turn. */
	private checkIdle(turn: Turn): void {
		// An open request means agy is waiting on the user, not stuck.
		if (turn.cancelled || turn.ended || !turn.active || turn.openRequests > 0) return;
		if (!turn.text.trim() || turn.last !== "text") return;
		for (const t of turn.tools.values()) if (!t.done) return;
		if (Date.now() - turn.lastActivity < acpTimings.idleFinishMs) return;
		turn.onEvent({ type: "notice", text: IDLE_NOTICE });
		turn.cancelled = true;
		void this.settle(turn).then((result) => {
			turn.end(result);
			this.forceStop(turn);
		});
	}

	/** Inactivity watchdog for every turn: agy sent nothing (and waits on no one) for too long, so it is stuck.
	 *  End the turn, kill agy and resume the conversation in a fresh process on the next send. */
	private checkInactive(turn: Turn): void {
		if (turn.cancelled || turn.ended || !turn.active || turn.openRequests > 0) return;
		let toolRunning = false;
		for (const t of turn.tools.values()) if (!t.done) toolRunning = true;
		const limit = toolRunning ? acpTimings.toolInactivityMs : acpTimings.inactivityMs;
		if (Date.now() - turn.lastActivity < limit) return;
		turn.onEvent({ type: "notice", text: `agy sent nothing for ${Math.round(limit / 60_000)} minutes; ending its turn and restarting agy (the conversation continues)` });
		turn.cancelled = true;
		for (const cancel of turn.cancelWaiters) cancel();
		const proc = this.proc;
		// The next send resumes this conversation in a fresh agy (reset() clears this).
		if (this.sessionId) this.resumeId = this.sessionId;
		// End the turn first: once agy is killed, the failed prompt would settle the turn as cancelled.
		void this.settle(turn).then((result) => {
			if (turn.text) turn.end(result);
			else turn.fail(new Error("agy stopped responding and was restarted; send the message again"));
			if (!proc || this.proc !== proc) return;
			this.dropConnection();
			void killTree(proc.pid, true);
		});
	}

	/**
	 * Ask the agent to cancel the turn; if its work has not settled after a grace period, kill agy
	 * (the server's children), and after another, restart the server.
	 */
	private forceStop(turn: Turn): void {
		const sessionId = turn.active?.sessionId;
		if (!sessionId) return;
		if (this.conn) void this.conn.then((c) => c.agent.notify(methods.agent.session.cancel, { sessionId })).catch(() => {});
		const proc = this.proc;
		if (!proc) return;
		void (async () => {
			await Bun.sleep(acpTimings.killGraceMs);
			if (turn.settled || this.proc !== proc) return;
			// Under a wrapper agy is one of proc's descendants too, so its commands can't be killed alone: restart it.
			if (!this.wrapped) {
				await killTree(proc.pid, false);
				await Bun.sleep(acpTimings.killGraceMs);
				if (turn.settled || this.proc !== proc) return;
			}
			// Settle our state before awaiting the kill, which could otherwise tear down a newer connection. A session
			// reset() meanwhile is not resumed.
			const keepSession = this.sessionId === sessionId;
			this.dropConnection();
			if (keepSession) {
				this.resumeId = sessionId;
				this.restartNote = RESTART_NOTICE;
			}
			await killTree(proc.pid, true);
		})();
	}

	async reset(): Promise<void> {
		this.agyTasks.stopAll();
		this.session = undefined;
		this.sessionId = undefined;
		this.pendingInstructions = undefined;
		this.hostMcp = new Set();
		this.resumeId = undefined;
		this.restartNote = undefined;
		this.opts.onSessionId?.(undefined);
		this.options = [];
		this.availableModels = undefined;
	}

	async close(): Promise<void> {
		const proc = this.proc;
		this.dropConnection();
		// End the commands agy started too, so none outlives it.
		if (proc) await killTree(proc.pid, false);
		proc?.kill();
		await proc?.exited;
	}

	// --- connection & session ---------------------------------------------------

	private connect(): Promise<ClientConnection> {
		if (!this.conn) {
			const conn: Promise<ClientConnection> = this.start().catch((e) => {
				// A stale start (closed while it waited) must not tear down a newer connection.
				if (this.conn === conn) {
					this.proc?.kill();
					this.dropConnection();
				}
				throw e;
			});
			this.conn = conn;
		}
		return this.conn;
	}

	/** The read-only sandbox lets only Google's APIs through, which OpenCode's other providers can't work with. */
	private assertSandboxCanRun(): void {
		if (!reachesGoogleOnly(this.model))
			throw new Error(`${this.model} can't run for the read-only ${this.role}: its sandbox reaches only Google's APIs, so of OpenCode's models only the Google ones (providers google-ai-plan, google, google-vertex) work here.`);
	}

	private async start(): Promise<ClientConnection> {
		const agent = this.agentName;
		// $OUROBOROS_ACP_CMD replaces the agy command only.
		const custom = agent === "agy" ? process.env.OUROBOROS_ACP_CMD?.trim() : undefined;
		const cmd = custom ? custom.split(/\s+/) : agent === "opencode" ? [process.env.OPENCODE_BIN || Bun.which("opencode") || "opencode", "acp"] : [process.env.AGY_BIN || Bun.which("agy") || "agy", "acp"];
		const oldAgy = agent === "agy" ? ` ${OLD_AGY}` : "";
		// The whole agy process is sandboxed, as its commands can't be wrapped one by one (it has no ACP terminals).
		// Unsupported platforms keep the allowlist; a sandbox that is supported but fails to set up is an error.
		let argv = cmd;
		let env: NodeJS.ProcessEnv = process.env;
		let cleanup: () => void = noop;
		let github = false;
		const sandbox = !custom && this.opts.readOnly && acpSandbox.available();
		if (sandbox) this.assertSandboxCanRun();
		if (sandbox) {
			const drops = this.drops;
			try {
				({ argv, env, cleanup, github = false } = await acpSandbox.wrap(cmd, this.opts.cwd, agent, { hosts: mcpHosts(this.rawMcpServers() as { type?: string; url?: string }[]) }));
			} catch (e) {
				throw new Error(`Could not set up the sandbox for the read-only ${agent} agent (${errorText(e)}).`, { cause: e });
			}
			// close() (or a restart) while the sandbox was set up: this start is stale and must not spawn agy.
			if (this.drops !== drops) {
				cleanup();
				throw new Error(`${agent}: the connection was closed while it started`);
			}
		}
		let proc: Subprocess<"pipe", "pipe", "inherit" | "ignore">;
		try {
			proc = Bun.spawn(argv, {
				cwd: this.opts.cwd,
				env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: process.env.OUROBOROS_DEBUG ? "inherit" : "ignore",
			});
		} catch (e) {
			cleanup();
			throw new Error(`Could not start ${cmd.join(" ")} (${errorText(e)}).${oldAgy}`, { cause: e });
		}
		this.proc = proc;
		this.sandboxed = sandbox;
		this.githubReadable = sandbox && github;
		// macOS's sandbox-exec execs agy, so proc is agy; Linux's bwrap stays as its parent.
		this.wrapped = sandbox && process.platform !== "darwin";
		const toChild = new WritableStream<Uint8Array>({
			write(chunk) {
				proc.stdin.write(chunk);
				proc.stdin.flush();
			},
			close() {
				proc.stdin.end();
			},
		});
		const conn = client({ name: "ouroboros" })
			.onNotification(methods.client.session.update, ({ params }) => this.onUpdate(params))
			.onRequest(methods.client.session.requestPermission, ({ params }) => this.onPermission(params))
			.onRequest(methods.client.elicitation.create, ({ params }) => this.onElicitation(params))
			.connect(ndJsonStream(toChild, proc.stdout));
		proc.exited.then(() => {
			cleanup();
			conn.close();
			if (this.proc === proc) this.dropConnection();
		});
		let init;
		try {
			init = await conn.agent.request(methods.agent.initialize, {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: this.opts.askQuestion ? { elicitation: { form: {} } } : {},
				clientInfo: { name: "ouroboros", version: "1.0.0" },
			});
		} catch (e) {
			if (custom) throw e;
			const code = conn.signal.aborted ? await Promise.race([proc.exited, Bun.sleep(500)]) : undefined;
			throw new Error(`${typeof code === "number" ? `${agent} acp exited with code ${code}` : errorText(e)}.${oldAgy}`, { cause: e });
		}
		this.canResume = !!init.agentCapabilities?.sessionCapabilities?.resume;
		this.canImage = !!init.agentCapabilities?.promptCapabilities?.image;
		this.canLoad = !!init.agentCapabilities?.loadSession;
		const meta = init.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined;
		this.canSystemPrompt = !!meta?.antigravity?.systemPrompt?.append;
		this.mcpCaps = { http: !!init.agentCapabilities?.mcpCapabilities?.http, sse: !!init.agentCapabilities?.mcpCapabilities?.sse };
		this.mcpNoticed.clear();
		return conn;
	}

	private dropConnection(): void {
		// agy's background commands end with the process (a restart or close kills its tree).
		this.agyTasks.stopAll();
		this.drops++;
		this.proc = undefined;
		this.conn = undefined;
		this.session = undefined;
		this.sessionId = undefined;
		this.hostMcp = new Set();
		this.options = [];
		this.waitedForModels = false;
	}

	private ensureSession(): Promise<string> {
		return (this.session ??= (async () => {
			const conn = await this.connect();
			const resumed = await this.resumeSession(conn);
			let res: { sessionId: string; configOptions?: SessionConfigOption[] | null; models?: { availableModels?: { modelId: string; name: string }[] | null } | null } | undefined = resumed;
			if (!res) {
				// Instructions go with a new conversation only: agy keeps them with it, so a resume must not repeat them.
				const opt = this.opts.instructions;
				const text = (typeof opt === "function" ? opt() : opt)?.trim();
				const meta = text && this.canSystemPrompt ? { _meta: { antigravity: { systemPrompt: { append: text } } } } : {};
				res = await conn.agent.request(methods.agent.session.new, { cwd: this.opts.cwd, mcpServers: this.mcpServers(), ...meta });
				this.pendingInstructions = text && !this.canSystemPrompt ? { sessionId: res.sessionId, text } : undefined;
			}
			this.sessionId = res.sessionId;
			this.options = res.configOptions ?? [];
			// session/new reports its models outside the SDK's stable types.
			this.availableModels = (res as { models?: { availableModels?: { modelId: string; name: string }[] | null } | null }).models?.availableModels ?? undefined;
			await this.applyConfig(res.sessionId);
			this.opts.onSessionId?.(res.sessionId);
			return res.sessionId;
		})().catch((e) => {
			this.session = undefined;
			throw new Error(`${this.agentName}: ${errorText(e)}`);
		}));
	}

	/** The host's MCP servers the agent can use; it is told once per connection about the others. */
	private rawMcpServers(): McpServer[] {
		const opt = this.opts.mcpServers;
		return (typeof opt === "function" ? opt() : opt) ?? [];
	}

	private mcpServers(): McpServer[] {
		const servers = this.rawMcpServers();
		const accepted = ["stdio", ...(this.mcpCaps.http ? ["http"] : []), ...(this.mcpCaps.sse ? ["sse"] : [])];
		const usable = servers.filter((s) => {
			const type = "type" in s && s.type ? s.type : "stdio";
			if (accepted.includes(type)) return true;
			if (!this.mcpNoticed.has(s.name)) {
				this.mcpNoticed.add(s.name);
				this.opts.onNotice?.(`${this.agentName} can't use MCP server "${s.name}" (${type} is not supported; it accepts ${accepted.join(", ")}); its tools are unavailable.`);
			}
			return false;
		});
		this.hostMcp = new Set(usable.map((s) => s.name));
		return usable;
	}

	/** Resume (or load) the --resume session once, if the agent supports it. Undefined: start a new session. */
	private async resumeSession(conn: ClientConnection) {
		const saved = this.resumeId;
		this.resumeId = undefined;
		if (!saved) return;
		const sessionId = this.agentName === "agy" ? await nativeSessionId(saved) : saved;
		const req = { sessionId, cwd: this.opts.cwd, mcpServers: this.mcpServers() };
		try {
			// sessionId is set only afterwards, so the history session/load replays is not shown as a new turn.
			const method = this.canResume ? methods.agent.session.resume : this.canLoad ? methods.agent.session.load : undefined;
			if (method) {
				const res = (await conn.agent.request(method, req)) as { configOptions?: SessionConfigOption[] | null; models?: { availableModels?: { modelId: string; name: string }[] | null } | null } | null;
				return { sessionId, configOptions: res?.configOptions, models: res?.models };
			}
			this.opts.onNotice?.(`${this.agentName} cannot resume sessions; the ${this.role} starts a new conversation.`);
		} catch (e) {
			this.opts.onNotice?.(`Could not resume the ${this.role}'s ${this.agentName} session (${errorText(e)}); starting a new conversation.`);
		}
	}

	/** Bring the session's model, thought level and mode in line with ours. No-op when they match. */
	private async applyConfig(sessionId: string): Promise<void> {
		// A model switch within a running sandboxed OpenCode doesn't pass through start().
		if (this.sandboxed) this.assertSandboxCanRun();
		const opt = await this.modelOption();
		const model = agentModel(this.model);
		if (opt?.type === "select") {
			const values = choices(opt).map((o) => o.value);
			if (values.includes(model)) {
				await this.setOption(sessionId, opt, model, true);
			} else {
				// agy lists base models and keeps the effort in a separate thought_level option; our ids carry both.
				const parsed = parseAgyEffort(model);
				if (!parsed || !values.includes(parsed.base)) {
					let ids = this.availableModels?.length ? this.availableModels.map((m) => m.modelId) : values;
					// OpenCode lists every provider's models: name the ones of this model's provider.
					const provider = model.includes("/") ? model.slice(0, model.indexOf("/") + 1) : "";
					if (provider && ids.some((id) => id.startsWith(provider))) ids = ids.filter((id) => id.startsWith(provider));
					throw new Error(`unknown ${this.agentName} model "${model}" (available: ${ids.join(", ")})`);
				}
				await this.setOption(sessionId, opt, parsed.base, true);
				// Required: an effort agy does not offer must fail (and setModel roll back), not run at the old level.
				await this.setOption(sessionId, this.findOption("thought_level"), parsed.effort, true);
			}
		}
		const mode = this.findOption("mode");
		if (this.opts.readOnly) await this.setOption(sessionId, mode, "plan", false);
		else await this.setOption(sessionId, mode, this.agentName === "opencode" ? "build" : "auto", false);
	}

	private async setOption(sessionId: string, opt: SessionConfigOption | undefined, value: string, required: boolean) {
		if (opt?.type !== "select" || opt.currentValue === value) return;
		const values = choices(opt).map((o) => o.value);
		if (!values.includes(value)) {
			if (required) throw new Error(`unknown ${this.agentName} ${opt.id} "${value}" (available: ${values.join(", ")})`);
			return;
		}
		const conn = await this.connect();
		const res = await conn.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: opt.id, value });
		if (this.sessionId === sessionId) this.options = res.configOptions;
	}

	private findOption(key: "model" | "mode" | "thought_level"): SessionConfigOption | undefined {
		return this.options.find((o) => o.category === key) ?? this.options.find((o) => o.id === key);
	}

	/** The model option, waiting (once) briefly for a server that discovers models after session/new. */
	private async modelOption(): Promise<SessionConfigOption | undefined> {
		const deadline = Date.now() + MODEL_WAIT_MS;
		while (!this.findOption("model") && !this.waitedForModels && Date.now() < deadline) {
			await new Promise<void>((resolve) => {
				this.optionsChanged = resolve;
				setTimeout(resolve, deadline - Date.now());
			});
		}
		this.waitedForModels = true;
		return this.findOption("model");
	}

	// --- incoming messages ------------------------------------------------------

	private onUpdate({ sessionId, update: u }: SessionNotification): void {
		if (sessionId !== this.sessionId) return;
		if (u.sessionUpdate === "config_option_update") {
			this.options = u.configOptions;
			this.optionsChanged();
			return;
		}
		const turn = this.live;
		if (!turn) return;
		turn.lastActivity = Date.now();
		turn.marks++;
		if (u.sessionUpdate === "available_commands_update") return;
		turn.last = u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? "text" : "other";
		switch (u.sessionUpdate) {
			case "agent_message_chunk":
				if (u.content.type === "image") turn.onEvent({ type: "image", mimeType: u.content.mimeType, data: u.content.data });
				if (u.content.type === "text") {
					// Chunks carry no message boundaries; text resuming after a tool call is a new message.
					const text = turn.text && turn.afterTool ? `\n\n${u.content.text}` : u.content.text;
					turn.afterTool = false;
					this.flushToolSummary(turn);
					turn.text += text;
					turn.onEvent({ type: "text", text });
				}
				break;
			case "agent_thought_chunk":
				if (u.content.type === "text") turn.onEvent({ type: "thinking", text: u.content.text });
				break;
			case "tool_call":
			case "tool_call_update":
				this.onTool(turn, u);
				break;
			case "usage_update":
				if (u.size > 0 && u.used >= 0) turn.onEvent({ type: "context", used: u.used, size: u.size });
				break;
		}
	}

	private onTool(turn: Turn, u: ToolCallUpdate): void {
		const id = u.toolCallId;
		turn.afterTool = true;
		let tool = turn.tools.get(id);
		// A schedule call's input when it first arrives on an update: the page needs it to show the call's details.
		let lateInput: unknown;
		// agy's background commands and manage_task calls (not OpenCode's, which runs through this backend too).
		const agy = this.agentName === "agy" ? this.agyTasks : undefined;
		for (const loc of u.locations ?? []) if (PLAN_FILE.test(loc.path)) turn.planFiles.add(loc.path);
		if (!tool) {
			const json = agyToolJson(u.rawInput);
			tool = { name: toolName(u), summary: json ? toolSummary({ toolCallId: id, title: String(json.toolSummary) }) : toolSummary(u, this.opts.cwd), done: false, kind: u.kind };
			if (agy) Object.assign(tool, agy.onToolUpdate(id, u.rawInput));
			const mcp = agy && mcpCall(u.rawInput);
			if (mcp) Object.assign(tool, { name: mcp.name, mcp: true }, mcpSummary(mcp.args) && { summary: mcpSummary(mcp.args) });
			const sched = tool.name === "schedule" ? scheduleSummary(u.rawInput) : undefined;
			if (sched) {
				tool.summary = sched;
				tool.scheduled = true;
			}
			turn.tools.set(id, tool);
			turn.batch.push({ id, kind: u.kind ?? undefined });
			turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: "started", input: toolInput(mcp ? mcp.args : u.rawInput) });
		} else {
			if (u.kind) tool.kind = u.kind;
			const patch = agy?.onToolUpdate(id, u.rawInput);
			if (patch?.name) tool.name = patch.name;
			// agy's MCP call whose server and tool arrive on a later update.
			const mcp = agy && !tool.mcp ? mcpCall(u.rawInput) : undefined;
			if (mcp) {
				Object.assign(tool, { name: mcp.name, mcp: true }, mcpSummary(mcp.args) && { summary: mcpSummary(mcp.args) });
				lateInput = toolInput(mcp.args);
				if (!tool.done && u.status !== "completed" && u.status !== "failed") turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: "started", input: lateInput });
			}
			// agy refines a call's title as it learns more (e.g. once the path is known): show the latest one. A
			// manage_task call keeps the summary naming its task.
			const sched = tool.name === "schedule" ? scheduleSummary(u.rawInput) : undefined;
			if (sched && !tool.scheduled) lateInput = toolInput(u.rawInput);
			if (sched) tool.scheduled = true;
			const summary = patch?.summary ?? sched ?? (u.title && !agyToolJson(u.rawInput) && !tool.scheduled && !tool.mcp ? toolSummary({ ...u, kind: u.kind ?? tool.kind }, this.opts.cwd) : undefined);
			if (summary !== undefined && summary !== tool.summary) {
				tool.summary = summary;
				if (!tool.done && u.status !== "completed" && u.status !== "failed") {
					turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: "started", ...(lateInput !== undefined ? { input: lateInput } : {}) });
				}
			}
		}
		if ((u.status === "completed" || u.status === "failed") && !tool.done) {
			tool.done = true;
			let output: string | undefined;
			if (this.agentName === "opencode") output = openCodeOutput(u);
			else {
				const raw = u.rawOutput ?? (u.content?.length ? u.content : undefined);
				// agy's results may be JSON with a `toolSummary`: show that instead of the raw command.
				const outJson = agyToolJson(raw);
				const json = outJson ?? agyToolJson(u.rawInput);
				if (json) tool.summary = toolSummary({ toolCallId: id, title: String(json.toolSummary) });
				output = (outJson && agyToolOutput(outJson)) ?? toolOutput(raw);
			}
			if (agy) {
				agy.onToolUpdate(id, u.rawInput);
				const patch = agy.onToolDone(id, tool.kind, u.status, tool.summary, output);
				tool.name = patch?.name ?? tool.name;
				tool.summary = patch?.summary ?? tool.summary;
				output = patch?.output ?? output;
			}
			for (const c of u.content ?? []) {
				if (c.type === "content" && c.content.type === "image") turn.onEvent({ type: "image", mimeType: c.content.mimeType, data: c.content.data, parentId: id });
			}
			turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: u.status, output, ...(lateInput !== undefined ? { input: lateInput } : {}) });
		}
	}

	/** agy has no tool_use_summary like Claude's: describe the run of calls since the last text ourselves. */
	private flushToolSummary(turn: Turn): void {
		const batch = turn.batch;
		turn.batch = [];
		const summary = batchSummary(batch.map((b) => b.kind));
		if (summary) turn.onEvent({ type: "tool-summary", summary, toolIds: batch.map((b) => b.id) });
	}

	/** Wraps up a turn agy ended (or that went quiet) into its result: an error, named for the session to report, when
	 *  its reply stops at a failed model call, so a loop does not pass the error on as the reply. Plan documents are
	 *  surfaced only otherwise, so they neither stand in for the failed reply nor hide its error line. */
	private async settle(turn: Turn): Promise<TurnResult> {
		this.flushToolSummary(turn);
		const error = turnError(turn.text);
		if (error !== undefined) return { text: turn.text, stopReason: "error", error: `${this.agentName}: ${error.replace(WARNING_SIGN, "")}` };
		await this.surfacePlanFiles(turn).catch(() => {});
		return { text: turn.text, stopReason: "end_turn" };
	}

	/** If agy still put its answer in a plan document instead of the chat, show the document in the chat. */
	private async surfacePlanFiles(turn: Turn): Promise<void> {
		for (const path of turn.planFiles) {
			const doc = (await Bun.file(path).text().catch(() => "")).trim();
			if (doc.length <= turn.text.trim().length) continue;
			const text = `${turn.text ? "\n\n" : ""}${doc}`;
			turn.text += text;
			turn.onEvent({ type: "text", text });
		}
	}

	/** Runs a request agy made to us while it waits: the watchdog stands down for its duration, and an interrupt
	 *  or inactivity trip resolves it with `cancelled` at once. */
	private async asking<T>(turn: Turn | undefined, cancelled: T, run: () => Promise<T>): Promise<T> {
		if (!turn) return run();
		if (turn.cancelled) return cancelled;
		const stop = Promise.withResolvers<T>();
		const cancel = () => stop.resolve(cancelled);
		turn.cancelWaiters.add(cancel);
		turn.openRequests++;
		try {
			return await Promise.race([run(), stop.promise]);
		} finally {
			turn.cancelWaiters.delete(cancel);
			turn.openRequests--;
			turn.lastActivity = Date.now();
			// Not at once: the SDK sends our reply to agy after this handler returns, and a steer must follow it.
			if (turn.held.length) setTimeout(() => this.flushHeld(turn), 0);
		}
	}

	private onPermission(p: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		return this.asking(this.live ?? this.turn, cancelled, async () => {
			const tc = p.toolCall;
			if (tc.toolCallId.startsWith("interaction_")) return this.permissionQuestion(p, cancelled);
			const turn = this.live ?? this.turn;
			if (turn?.cancelled) return cancelled;
			const pick = (allow: boolean): RequestPermissionResponse => {
				const kind = allow ? "allow" : "reject";
				const option = p.options.find((o) => o.kind === `${kind}_once`) ?? p.options.find((o) => o.kind.startsWith(kind));
				return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
			};
			const input = tc.rawInput && typeof tc.rawInput === "object" ? (tc.rawInput as Record<string, unknown>) : {};
			const command = str(input.CommandLine) || str(input.command);
			// agy's MCP calls are named as for Claude. The host's own servers are its tools (a read-only tutor's widgets),
			// so they take the normal way below; other servers stay refused when read-only.
			const mcp = this.agentName === "agy" ? mcpCall(tc.rawInput) : undefined;
			const hostMcp = !!mcp && this.hostMcp.has(mcp.server);
			// Read-only holds even with --yolo, as for Claude: only an allowlist runs, everything else is refused.
			if (this.opts.readOnly && !hostMcp) {
				const refuse = (what: string) => {
					turn?.denied.push(what);
					return pick(false);
				};
				switch (tc.kind) {
					case "read":
					case "search":
					case "think":
					case "fetch":
						return pick(true);
					case "execute":
						// Sandboxed, the kernel stops writes and the proxy stops the network, so any command may run.
						return command && (this.sandboxed || isReadOnlyCommand(command, this.opts.cwd)) ? pick(true) : refuse(command || toolSummary(tc, this.opts.cwd));
					default:
						// Edits, deletes, moves, mode switches and unknown kinds.
						return refuse(`${toolName(tc)} ${toolSummary(tc, this.opts.cwd)}`);
				}
			}
			if (this.yolo) return pick(true);
			if (!this.opts.askPermission) return pick(false);
			if (mcp) {
				const allow = await this.opts.askPermission({ tool: mcp.name, summary: mcpSummary(mcp.args) ?? toolSummary(tc, this.opts.cwd), detail: JSON.stringify(mcp.args, null, 2) });
				return pick(allow === true);
			}
			const detail = command || (tc.rawInput ? (typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2)) : undefined);
			// agy titles a manage_task request with the bare tool name: name the task and the action instead.
			const row = this.agentName === "agy" ? this.agyTasks.permissionRow(tc.toolCallId, tc.rawInput) : undefined;
			const allow = await this.opts.askPermission({ tool: row?.name ?? toolName(tc), summary: row?.summary ?? toolSummary(tc, this.opts.cwd), detail });
			return pick(allow === true);
		});
	}

	/** agy asks a single-choice question as a permission request: the title is the question, the options the choices. */
	private async permissionQuestion(p: RequestPermissionRequest, cancelled: RequestPermissionResponse): Promise<RequestPermissionResponse> {
		if (!this.opts.askQuestion) return cancelled;
		// No OTHER_OPTION: a permission reply can only name one of agy's options, so free text would be lost.
		const options = p.options.map((o) => ({ label: o.name, description: "" }));
		const answers = await this.opts.askQuestion([{ question: p.toolCall.title || "Choose an option.", header: "Question", multiSelect: false, options }]);
		const label = answers?.[0]?.selected[0];
		const option = p.options.find((o) => o.name === label);
		return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : cancelled;
	}

	private onElicitation(p: CreateElicitationRequest): Promise<CreateElicitationResponse> {
		const askQuestion = this.opts.askQuestion;
		const form = p.mode === "form" ? parseForm((p as { requestedSchema?: unknown }).requestedSchema) : undefined;
		if (!askQuestion || !form) return Promise.resolve({ action: "decline" });
		return this.asking<CreateElicitationResponse>(this.live ?? this.turn, { action: "cancel" }, async () => {
			const answers = await askQuestion(form.questions);
			return answers ? { action: "accept", content: formContent(form.fields, answers) } : { action: "cancel" };
		});
	}
}

interface FormField {
	key: string;
	multi: boolean;
	/** Option label -> const. */
	consts: Map<string, string>;
	hasOther: boolean;
}

/** An elicitation form of agy's ask_question tool (properties q1, q1_other, q2, ...) as questions. */
function parseForm(schema: unknown): { questions: Question[]; fields: FormField[] } | undefined {
	const props = (schema as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties;
	if (!props || typeof props !== "object") return undefined;
	const keys = Object.keys(props).filter((k) => /^q\d+$/.test(k)).toSorted((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
	const questions: Question[] = [];
	const fields: FormField[] = [];
	for (const key of keys) {
		const f = props[key]!;
		const multi = f.type === "array";
		const items = f.items as Record<string, unknown> | undefined;
		const raw = multi ? (items?.anyOf ?? items?.oneOf) : (f.oneOf ?? f.anyOf);
		if (!Array.isArray(raw)) return undefined;
		const consts = new Map<string, string>();
		const options: Question["options"] = [];
		for (const o of raw as { const?: unknown; title?: unknown }[]) {
			if (o?.const === undefined) continue;
			const label = typeof o.title === "string" && o.title ? o.title : String(o.const);
			consts.set(label, String(o.const));
			options.push({ label, description: "" });
		}
		const hasOther = `${key}_other` in props;
		if (hasOther) options.push({ label: OTHER_OPTION, description: "" });
		if (!options.length) return undefined;
		questions.push({ question: str(f.title) || key, header: `Question ${key.slice(1)}`, multiSelect: multi, options });
		fields.push({ key, multi, consts, hasOther });
	}
	return questions.length ? { questions, fields } : undefined;
}

/** The elicitation reply content for the user's answers. */
function formContent(fields: FormField[], answers: QuestionAnswer[]): Record<string, string | string[]> {
	const content: Record<string, string | string[]> = {};
	fields.forEach((f, i) => {
		const a = answers[i];
		if (!a) return;
		const picked = a.selected.flatMap((l) => (f.consts.has(l) ? [f.consts.get(l)!] : []));
		if (picked.length) content[f.key] = f.multi ? picked : picked[0]!;
		const other = a.other?.trim();
		if (other && f.hasOther) content[`${f.key}_other`] = other;
	});
	return content;
}

/** Sessions saved before agy had its own ACP server are ids of the old shim; ~/.agy-acp/sessions.json maps them to
 *  agy conversation ids, which native sessions use as their ids. */
async function nativeSessionId(id: string): Promise<string> {
	try {
		const file = await Bun.file(`${process.env.HOME || homedir()}/.agy-acp/sessions.json`).json();
		const conversationId = (file as { sessions?: Record<string, { conversationId?: unknown }> })?.sessions?.[id]?.conversationId;
		if (typeof conversationId === "string" && conversationId) return conversationId;
	} catch {}
	return id;
}

/** Every descendant of pid, parents before children; none if pgrep is unavailable. */
async function descendants(pid: number): Promise<number[]> {
	try {
		const proc = Bun.spawn(["pgrep", "-P", String(pid)], { stdout: "pipe", stderr: "ignore" });
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		const kids = out.split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 0);
		const all: number[] = [];
		for (const k of kids) all.push(k, ...(await descendants(k)));
		return all;
	} catch {
		return [];
	}
}

/** SIGKILL pid's descendants deepest first, and pid itself when withRoot. */
async function killTree(pid: number, withRoot: boolean): Promise<void> {
	const pids = (await descendants(pid)).toReversed();
	if (withRoot) pids.push(pid);
	for (const p of pids) {
		try {
			process.kill(p, "SIGKILL");
		} catch {}
	}
}

/** The values of a select option (flattening groups); none for other option types. */
function choices(opt: SessionConfigOption): SessionConfigSelectOption[] {
	return opt.type === "select" ? opt.options.flatMap((o) => ("group" in o ? o.options : [o])) : [];
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function toolName(u: ToolCallUpdate): string {
	if (u.kind && u.kind !== "other") return u.kind[0]!.toUpperCase() + u.kind.slice(1);
	return u.name || u.title?.split(/\s/)[0] || "Tool";
}

export function toolSummary(u: ToolCallUpdate, cwd?: string): string {
	// agy titles file tools with the bare tool name ("read_file"); the path is more useful.
	// A file read shows the path being read unless the title already names the file. Read and edited files
	// show their path relative to cwd when inside it.
	const path = u.locations?.[0]?.path || (u.kind === "read" ? inputPath(u.rawInput) : undefined);
	const title = u.title ?? "";
	const usePath = !!path && (!title.includes(" ") || (u.kind === "read" && !title.includes(path.split(/[\\/]/).pop()!)));
	const s = (usePath ? (u.kind === "read" || u.kind === "edit" ? relativePath(path, cwd) : path) : title).replace(/\s+/g, " ").trim();
	return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

const KIND_VERBS: Record<string, [string, string, string]> = {
	read: ["Read", "file", "files"],
	edit: ["Edited", "file", "files"],
	delete: ["Deleted", "file", "files"],
	move: ["Moved", "file", "files"],
	search: ["Ran", "search", "searches"],
	execute: ["Ran", "command", "commands"],
	fetch: ["Fetched", "URL", "URLs"],
	think: ["Thought", "time", "times"],
};

/** "Read 3 files, ran 2 commands" for a run of ACP tool calls by kind; undefined for fewer than two calls. */
export function batchSummary(kinds: (string | undefined)[]): string | undefined {
	if (kinds.length < 2) return undefined;
	const counts = new Map<string, number>();
	for (const k of kinds) {
		const key = k && KIND_VERBS[k] ? k : "other";
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const parts = [...counts].map(([k, n]) => {
		const v = KIND_VERBS[k];
		return v ? `${v[0]} ${n} ${n === 1 ? v[1] : v[2]}` : `Made ${n} other call${n === 1 ? "" : "s"}`;
	});
	return parts.map((p, i) => (i ? p[0]!.toLowerCase() + p.slice(1) : p)).join(", ");
}

function errorText(e: unknown): string {
	if (e instanceof RequestError) {
		const details = (e.data as { details?: unknown } | undefined)?.details;
		const msg = e.message.replace(/^Internal error: /, "");
		return msg === "Internal error" && details ? String(details) : msg;
	}
	return e instanceof Error ? e.message : String(e);
}

/** `agy usage --json` for the current model's group; undefined when agy is missing or fails. */
async function agyUsage(model: string): Promise<Usage | undefined> {
	try {
		return parseAgyUsage(JSON.parse(await runCli([process.env.AGY_BIN || "agy", "usage", "--json"])), model);
	} catch {
		return undefined;
	}
}

/** A CLI's stdout. Throws when it can't start, exits non-zero, or stalls (killed after 15 s, e.g. offline or hung). */
async function runCli(cmd: string[]): Promise<string> {
	const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
	const timer = setTimeout(() => proc.kill(), 15_000);
	const out = await new Response(proc.stdout).text().finally(() => clearTimeout(timer));
	const code = await proc.exited;
	if (code !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} ${proc.signalCode ? "timed out" : `exited with code ${code}`}`);
	return out;
}

/** The line agy writes into its reply when a model call fails ("⚠ NOT_FOUND (code 404): Requested entity was not
 *  found."); it then ends the turn as if the reply were complete. */
const AGY_TURN_ERROR = /^⚠\uFE0F?\s*[A-Z][A-Z0-9_]* \(code \d+\): /;

/** The warning sign an agent opens its error line with. */
const WARNING_SIGN = /^⚠\uFE0F?\s*/;

/** The agent's error for a failed model call, when the reply's last line is one: agy's coded line, or a quota or
 *  rate-limit sentence without a code, as OpenCode writes ("⚠ Individual quota reached. … Resets in 20h38m"). */
function turnError(text: string): string | undefined {
	const line = errorLine(text);
	const sign = WARNING_SIGN.exec(line);
	return AGY_TURN_ERROR.test(line) || (sign && isLimitSentence(line.slice(sign[0].length))) ? line : undefined;
}

/** The last line of a reply, where agy writes the error of a failed model call. */
function errorLine(text: string): string {
	return text.trimEnd().split("\n").pop()?.trim() ?? "";
}

/** Whether the turn did anything beyond agy's own error line: wrote text, or called a tool. */
function producedOutput(turn: Turn): boolean {
	if (turn.tools.size) return true;
	const lines = turn.text.trimEnd().split("\n");
	if (turnError(turn.text) !== undefined) lines.pop();
	return lines.join("").trim() !== "";
}

/** How one attempt at a turn settled. */
type Outcome = { ok: true; result: TurnResult } | { ok: false; error: unknown };

/** A settled attempt as the turn's outcome: its result, or its error thrown. */
function surface(f: Outcome): TurnResult {
	if (!f.ok) throw f.error;
	return f.result;
}

/** The turn's result: its latest prompt request's. A superseded request may end or fail on its own; only the
 *  newest one decides the turn. */
async function latest(turn: Turn): Promise<PromptResponse> {
	for (;;) {
		const request = turn.active!.request;
		try {
			const res = await request;
			if (turn.active!.request === request) return res;
		} catch (e) {
			if (turn.active!.request === request) throw e;
		}
	}
}

/** The turn is over: steers still waiting (held back or not yet taken) are not delivered. */
function dropSteers(turn: Turn): void {
	for (const steer of [...turn.held, ...turn.steers]) steer.delivered.resolve(false);
	turn.held = [];
}

/** Clears what a failed attempt left on the turn, for the next attempt. */
function resetTurn(turn: Turn): void {
	turn.text = "";
	turn.afterTool = false;
	turn.last = "other";
	turn.tools.clear();
	turn.batch = [];
	turn.planFiles.clear();
	turn.denied = [];
}

/** agy's error when it could not load its model catalog in time. */
const UNKNOWN_MODEL = /is not recognized as a known model/;

/** Fallback model list from `agy models` (lines of `<id>\t<name>`). */
async function agyModels(): Promise<ModelInfo[]> {
	const out = await runCli([process.env.AGY_BIN || "agy", "models"]);
	return out
		.split("\n")
		.filter((l) => l.includes("\t"))
		.map((l) => {
			const [id, name] = l.split("\t") as [string, string];
			return { id: id.trim(), name: name.trim() || id.trim() };
		});
}

/** An OpenCode call's output: OpenCode sends the text (and any diffs) as `content`, and in rawOutput only the call's
 *  metadata (`{status, truncated, exit}`) plus, on failure, the `error`. Images are left out: they're shown apart. */
function openCodeOutput(u: ToolCallUpdate): string | undefined {
	const content = (u.content ?? []).filter((c) => !(c.type === "content" && c.content.type === "image"));
	return toolOutput(content) ?? toolOutput((u.rawOutput as { error?: unknown } | undefined)?.error);
}

/** `opencode models`: one `<provider>/<model>` per line. Throws when opencode is missing, fails or stalls. */
async function openCodeCliModels(): Promise<string[]> {
	const out = await runCli([process.env.OPENCODE_BIN || Bun.which("opencode") || "opencode", "models"]);
	return out
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.includes("/"));
}

/** "gemini-4-neon" -> "Gemini 4 Neon"; slashes inside a model id become " / ". */
function titleCase(id: string): string {
	return id
		.split("/")
		.map((part) => part.split(/[-_\s]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" "))
		.join(" / ");
}

/** OpenCode model ids as picker entries, for every provider OpenCode lists: the Google AI plan's models first, one per
 *  effort level, then the other providers' once each, named with their provider. Names are always derived from the id
 *  (so the CLI and the ACP session agree). */
function openCodeModelInfos(ids: string[]): ModelInfo[] {
	const plan: ModelInfo[] = [];
	const rest: ModelInfo[] = [];
	for (const id of new Set(ids)) {
		const slash = id.indexOf("/");
		const provider = id.slice(0, slash);
		const title = titleCase(id.slice(slash + 1));
		if (provider === GOOGLE_PLAN) plan.push(...OPENCODE_EFFORTS.map((e) => ({ id: `${OPENCODE_PREFIX}${id}-${e}`, name: `${title} via OpenCode (${e})` })));
		else rest.push({ id: `${OPENCODE_PREFIX}${id}`, name: `${title} via OpenCode (${provider})` });
	}
	return [...plan, ...rest];
}
