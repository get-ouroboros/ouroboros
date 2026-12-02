// Agent Client Protocol client driving Google Antigravity (via the antigravity-acp server,
// or any ACP agent given by $OUROBOROS_ACP_CMD).

import { agyToolJson, agyToolOutput, toolInput, toolOutput } from "./tool-detail.ts";
import { compiled } from "../compiled.ts";
import { fileURLToPath } from "node:url";
import {
	client,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	RequestError,
	type ClientConnection,
	type ContentBlock,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionConfigSelectOption,
	type SessionNotification,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { Subprocess } from "bun";
import type { AgentEvent, Backend, BackendOptions, Effort, ImageAttachment, ModelInfo, AgentRole, TurnResult } from "../types.ts";
import { inputPath, parseAgyEffort } from "../types.ts";
import { parseAgyUsage, type Usage } from "../usage.ts";

/** How long to wait for a model list the server discovers after session/new. */
const MODEL_WAIT_MS = 5000;

interface Turn {
	onEvent: (e: AgentEvent) => void;
	text: string;
	/** A tool call arrived since the last text chunk. */
	afterTool: boolean;
	cancelled: boolean;
	/** Resolves send() as cancelled; called by interrupt(). */
	onCancel: () => void;
	/** Session id while the session/prompt request is in flight. */
	prompting?: string;
	tools: Map<string, { name: string; summary: string; done: boolean }>;
	/** Tool calls since the last text, summarised as one tool-summary event when text resumes or the turn ends. */
	batch: { id: string; kind?: string }[];
	/** Plan documents agy wrote outside the project during this turn (plan mode does that). */
	planFiles: Set<string>;
}

/** Plan mode pushes agy to put its answer in a plan document; the reader of a read-only agent is the chat. */
const CHAT_ONLY = `Write your complete answer in your chat reply. Do not create a plan document, implementation plan, walkthrough or any other file, and do not ask for approval of a plan: nobody reads those files, only your chat reply is seen.`;

const PLAN_FILE = /[\\/]antigravity-cli[\\/]brain[\\/].*\.md$/;

/** Tail of the queue of agy turns across all AcpBackend instances. */
let agyTurns: Promise<void> = Promise.resolve();

export class AcpBackend implements Backend {
	readonly kind = "agy" as const;
	readonly role: AgentRole;
	private model: string;
	private proc?: Subprocess<"pipe", "pipe", "inherit" | "ignore">;
	private conn?: Promise<ClientConnection>;
	private session?: Promise<string>;
	private sessionId?: string;
	private options: SessionConfigOption[] = [];
	private optionsChanged = () => {};
	private waitedForModels = false;
	private turn?: Turn;
	/** Session to load/resume on the first ensureSession(), from --resume. */
	private resumeId?: string;
	private canResume = false;
	/** promptCapabilities.image from initialize. */
	private canImage = false;
	private canLoad = false;

	constructor(private readonly opts: BackendOptions) {
		this.role = opts.role;
		this.model = opts.model;
		this.resumeId = opts.resumeSessionId;
	}

	usage(): Promise<Usage | undefined> {
		return agyUsage(this.model);
	}

	getModel(): string {
		return this.model;
	}

	async setModel(id: string): Promise<void> {
		const prev = this.model;
		this.model = id;
		try {
			if (this.session) await this.applyConfig(await this.session);
		} catch (e) {
			this.model = prev;
			throw e;
		}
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

	async listModels(): Promise<ModelInfo[]> {
		await this.ensureSession();
		const opt = await this.modelOption();
		return opt ? choices(opt).map((o) => ({ id: o.value, name: o.name })) : agyModels();
	}

	async supportsImages(): Promise<boolean> {
		await this.connect();
		return this.canImage;
	}

	async send(prompt: string, onEvent: (e: AgentEvent) => void, images?: ImageAttachment[]): Promise<TurnResult> {
		// The turn exists from the start, so interrupt() works while it waits for the queue, the
		// connection or the session (agy can take a while to start).
		let onCancel!: () => void;
		const cancelledP = new Promise<void>((r) => (onCancel = r));
		let ended = false;
		// Events that arrive after an interrupted send() returned belong to no turn the caller still tracks.
		const emit = (e: AgentEvent) => void (ended || onEvent(e));
		const turn: Turn = { onEvent: emit, text: "", afterTool: false, cancelled: false, onCancel, tools: new Map(), batch: [], planFiles: new Set() };
		this.turn = turn;
		// antigravity-acp finds a turn's output by watching for new agy conversation files, so
		// two agy turns running at once (even in separate servers) get each other's output.
		const prev = agyTurns;
		const work = (async () => {
			try {
				await prev;
				// agy rejects every model id as unknown when its model catalog fetch times out; retry.
				for (let attempt = 1; ; attempt++) {
					try {
						return await this.runTurn(turn, prompt, images);
					} catch (e) {
						if (attempt >= 3 || turn.cancelled || turn.text || !UNKNOWN_MODEL.test(errorText(e))) throw e;
						await Bun.sleep(1000 * attempt);
					}
				}
			} finally {
				if (this.turn === turn) this.turn = undefined;
			}
		})();
		// The queue moves on only once this turn's work has really settled, even if send() returned early.
		agyTurns = work.then(
			() => {},
			() => {},
		);
		// interrupt() returns at once with what the turn produced so far, without waiting for the queue
		// or for the agent to acknowledge the cancel.
		const stopped = cancelledP.then((): TurnResult => {
			this.flushToolSummary(turn);
			ended = true;
			return { text: turn.text, stopReason: "cancelled" };
		});
		return Promise.race([work, stopped]);
	}

	private async runTurn(turn: Turn, prompt: string, images?: ImageAttachment[]): Promise<TurnResult> {
		const stopped = () => ({ text: turn.text, stopReason: "cancelled" });
		if (turn.cancelled) return stopped();
		if (images?.length && !(await this.supportsImages())) throw new Error("agy: this agent does not accept images (promptCapabilities.image is off)");
		const sessionId = await this.ensureSession();
		if (turn.cancelled) return stopped();
		await this.applyConfig(sessionId);
		const conn = await this.connect();
		if (turn.cancelled) return stopped();
		const proc = this.proc;
		try {
			const blocks: ContentBlock[] = (images ?? []).map((img) => ({ type: "image", mimeType: img.mimeType, data: img.data }));
			blocks.push({ type: "text", text: this.opts.readOnly ? `${prompt}\n\n${CHAT_ONLY}` : prompt });
			turn.prompting = sessionId;
			const res = await conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: blocks });
			this.flushToolSummary(turn);
			await this.surfacePlanFiles(turn);
			return { text: turn.text, stopReason: turn.cancelled ? "cancelled" : res.stopReason };
		} catch (e) {
			if (turn.cancelled) return stopped();
			// A closed connection usually means the server died; report its exit code instead.
			const code = conn.signal.aborted && proc ? await Promise.race([proc.exited, Bun.sleep(500)]) : undefined;
			throw new Error(typeof code === "number" ? `agy: ACP server exited with code ${code}` : `agy: ${errorText(e)}`, { cause: e });
		} finally {
			turn.prompting = undefined;
		}
	}

	async interrupt(): Promise<void> {
		const turn = this.turn;
		if (!turn || turn.cancelled) return;
		turn.cancelled = true;
		turn.onCancel();
		// Before the prompt is sent, runTurn sees the flag and returns; once sent, ask the agent to cancel.
		// The session stays open, so the next send() continues the same conversation.
		const sessionId = turn.prompting;
		if (sessionId && this.conn) void this.conn.then((c) => c.agent.notify(methods.agent.session.cancel, { sessionId })).catch(() => {});
	}

	async reset(): Promise<void> {
		this.session = undefined;
		this.sessionId = undefined;
		this.resumeId = undefined;
		this.opts.onSessionId?.(undefined);
		this.options = [];
	}

	async close(): Promise<void> {
		const proc = this.proc;
		this.dropConnection();
		proc?.kill();
		await proc?.exited;
	}

	// --- connection & session ---------------------------------------------------

	private connect(): Promise<ClientConnection> {
		return (this.conn ??= this.start().catch((e) => {
			this.proc?.kill();
			this.dropConnection();
			throw e;
		}));
	}

	private async start(): Promise<ClientConnection> {
		const env = { ...process.env };
		if (!env.AGY_BIN) {
			const agy = Bun.which("agy");
			if (agy) env.AGY_BIN = agy;
		}
		// The compiled executable has no bun or node_modules: it re-executes itself as the ACP server.
		if (compiled && !process.env.OUROBOROS_ACP_CMD) env.OUROBOROS_ACP_SERVER = "1";
		const cmd = process.env.OUROBOROS_ACP_CMD?.trim().split(/\s+/) ??
			(compiled ? [process.execPath] : ["bun", fileURLToPath(import.meta.resolve("antigravity-acp/index.ts"))]);
		const proc = Bun.spawn(cmd, {
			cwd: this.opts.cwd,
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: process.env.OUROBOROS_DEBUG ? "inherit" : "ignore",
		});
		this.proc = proc;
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
			.connect(ndJsonStream(toChild, proc.stdout));
		proc.exited.then(() => {
			conn.close();
			if (this.proc === proc) this.dropConnection();
		});
		const init = await conn.agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
			clientInfo: { name: "ouroboros", version: "1.0.0" },
		});
		this.canResume = !!init.agentCapabilities?.sessionCapabilities?.resume;
		this.canImage = !!init.agentCapabilities?.promptCapabilities?.image;
		this.canLoad = !!init.agentCapabilities?.loadSession;
		return conn;
	}

	private dropConnection(): void {
		this.proc = undefined;
		this.conn = undefined;
		this.session = undefined;
		this.sessionId = undefined;
		this.options = [];
	}

	private ensureSession(): Promise<string> {
		return (this.session ??= (async () => {
			const conn = await this.connect();
			const resumed = await this.resumeSession(conn);
			const res = resumed ?? (await conn.agent.request(methods.agent.session.new, { cwd: this.opts.cwd, mcpServers: [] }));
			this.sessionId = res.sessionId;
			this.options = res.configOptions ?? [];
			this.opts.onSessionId?.(res.sessionId);
			await this.applyConfig(res.sessionId);
			return res.sessionId;
		})().catch((e) => {
			this.session = undefined;
			throw new Error(`agy: ${errorText(e)}`);
		}));
	}

	/** Resume (or load) the --resume session once, if the agent supports it. Undefined: start a new session. */
	private async resumeSession(conn: ClientConnection) {
		const sessionId = this.resumeId;
		this.resumeId = undefined;
		if (!sessionId) return;
		const req = { sessionId, cwd: this.opts.cwd, mcpServers: [] };
		try {
			// sessionId is set only afterwards, so the history session/load replays is not shown as a new turn.
			const method = this.canResume ? methods.agent.session.resume : this.canLoad ? methods.agent.session.load : undefined;
			if (method) {
				const res = (await conn.agent.request(method, req)) as { configOptions?: SessionConfigOption[] | null } | null;
				return { sessionId, configOptions: res?.configOptions };
			}
			this.opts.onNotice?.(`agy cannot resume sessions; the ${this.role} starts a new conversation.`);
		} catch (e) {
			this.opts.onNotice?.(`Could not resume the ${this.role}'s agy session (${errorText(e)}); starting a new conversation.`);
		}
	}

	/** Bring the session's model (and plan mode when read-only) in line with ours. No-op when they match. */
	private async applyConfig(sessionId: string): Promise<void> {
		await this.setOption(sessionId, await this.modelOption(), this.model, true);
		if (this.opts.readOnly) await this.setOption(sessionId, this.findOption("mode"), "plan", false);
	}

	private async setOption(sessionId: string, opt: SessionConfigOption | undefined, value: string, required: boolean) {
		if (opt?.type !== "select" || opt.currentValue === value) return;
		const values = choices(opt).map((o) => o.value);
		if (!values.includes(value)) {
			if (required) throw new Error(`unknown agy ${opt.id} "${value}" (available: ${values.join(", ")})`);
			return;
		}
		const conn = await this.connect();
		const res = await conn.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: opt.id, value });
		if (this.sessionId === sessionId) this.options = res.configOptions;
	}

	private findOption(key: "model" | "mode"): SessionConfigOption | undefined {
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
		const turn = this.turn;
		if (!turn) return;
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
		for (const loc of u.locations ?? []) if (PLAN_FILE.test(loc.path)) turn.planFiles.add(loc.path);
		if (!tool) {
			const json = agyToolJson(u.rawInput);
			tool = { name: toolName(u), summary: json ? toolSummary({ toolCallId: id, title: String(json.toolSummary) }) : toolSummary(u), done: false };
			turn.tools.set(id, tool);
			turn.batch.push({ id, kind: u.kind ?? undefined });
			turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: "started", input: toolInput(u.rawInput) });
		} else if (u.title && !agyToolJson(u.rawInput) && toolSummary(u) !== tool.summary) {
			// agy refines a call's title as it learns more (e.g. once the path is known): show the latest one.
			tool.summary = toolSummary(u);
			if (!tool.done && u.status !== "completed" && u.status !== "failed") {
				turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: "started" });
			}
		}
		if ((u.status === "completed" || u.status === "failed") && !tool.done) {
			tool.done = true;
			const raw = u.rawOutput ?? (u.content?.length ? u.content : undefined);
			// agy's results may be JSON with a `toolSummary`: show that instead of the raw command.
			const outJson = agyToolJson(raw);
			const json = outJson ?? agyToolJson(u.rawInput);
			if (json) tool.summary = toolSummary({ toolCallId: id, title: String(json.toolSummary) });
			const output = (outJson && agyToolOutput(outJson)) ?? toolOutput(raw);
			for (const c of u.content ?? []) {
				if (c.type === "content" && c.content.type === "image") turn.onEvent({ type: "image", mimeType: c.content.mimeType, data: c.content.data, parentId: id });
			}
			turn.onEvent({ type: "tool", id, name: tool.name, summary: tool.summary, status: u.status, output });
		}
	}

	/** agy has no tool_use_summary like Claude's: describe the run of calls since the last text ourselves. */
	private flushToolSummary(turn: Turn): void {
		const batch = turn.batch;
		turn.batch = [];
		const summary = batchSummary(batch.map((b) => b.kind));
		if (summary) turn.onEvent({ type: "tool-summary", summary, toolIds: batch.map((b) => b.id) });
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

	private async onPermission(p: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		const allow =
			this.opts.yolo ||
			((await this.opts.askPermission?.({ tool: toolName(p.toolCall), summary: toolSummary(p.toolCall) })) ?? false);
		const kind = allow ? "allow" : "reject";
		const option =
			p.options.find((o) => o.kind === `${kind}_once`) ?? p.options.find((o) => o.kind.startsWith(kind));
		if (!option || this.turn?.cancelled) return { outcome: { outcome: "cancelled" } };
		return { outcome: { outcome: "selected", optionId: option.optionId } };
	}
}

/** The values of a select option (flattening groups); none for other option types. */
function choices(opt: SessionConfigOption): SessionConfigSelectOption[] {
	return opt.type === "select" ? opt.options.flatMap((o) => ("group" in o ? o.options : [o])) : [];
}

function toolName(u: ToolCallUpdate): string {
	if (u.kind && u.kind !== "other") return u.kind[0]!.toUpperCase() + u.kind.slice(1);
	return u.name || u.title?.split(/\s/)[0] || "Tool";
}

export function toolSummary(u: ToolCallUpdate): string {
	// agy titles file tools with the bare tool name ("read_file"); the path is more useful.
	// A file read shows the path being read unless the title already names the file.
	const path = u.locations?.[0]?.path || (u.kind === "read" ? inputPath(u.rawInput) : undefined);
	const title = u.title ?? "";
	const usePath = !!path && (!title.includes(" ") || (u.kind === "read" && !title.includes(path.split(/[\\/]/).pop()!)));
	const s = (usePath ? path : title).replace(/\s+/g, " ").trim();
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
		const proc = Bun.spawn([process.env.AGY_BIN || "agy", "usage", "--json"], { stdout: "pipe", stderr: "ignore" });
		const timer = setTimeout(() => proc.kill(), 15_000);
		const out = await new Response(proc.stdout).text();
		clearTimeout(timer);
		if ((await proc.exited) !== 0) return undefined;
		return parseAgyUsage(JSON.parse(out), model);
	} catch {
		return undefined;
	}
}

/** agy's error when it could not load its model catalog in time. */
const UNKNOWN_MODEL = /is not recognized as a known model/;

/** Fallback model list from `agy models` (lines of `<id>\t<name>`). */
async function agyModels(): Promise<ModelInfo[]> {
	const proc = Bun.spawn([process.env.AGY_BIN || "agy", "models"], { stdout: "pipe", stderr: "ignore" });
	const out = await new Response(proc.stdout).text();
	return out
		.split("\n")
		.filter((l) => l.includes("\t"))
		.map((l) => {
			const [id, name] = l.split("\t") as [string, string];
			return { id: id.trim(), name: name.trim() || id.trim() };
		});
}
