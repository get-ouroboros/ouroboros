// Minimal ACP agent over stdio for tests. Prompts containing SLOW wait for session/cancel,
// QUIET do the same without replying first (like agy before it has started the conversation),
// FAIL return a JSON-RPC error, DIE make the process exit mid-turn,
// HANG/HANGCHILD reply then never finish (HANGCHILD waits on a child process), ignoring cancel,
// SILENT never replies at all and ignores cancel (a stuck agy),
// PERM <kind> <command or path> asks session/request_permission and reports the outcome,
// INTERACT asks a single-choice question as an interaction_ permission request,
// STEERME replies, then waits (like agy mid-turn) until a newer session/prompt on the session takes the turn over,
// which ends this request with end_turn (STEERPERM asks a permission first; a steer containing REFUSE is rejected
// instead, as by an agent that does not take concurrent prompts); ANSWER replies with plain text only,
// ELICIT asks questions with elicitation/create and reports the reply (SAY ELICIT writes text first).

import {
	agent,
	methods,
	ndJsonStream,
	RequestError,
	type SessionConfigOption,
	type SessionUpdate,
} from "@agentclientprotocol/sdk";

interface MockSession {
	model: string;
	mode: string;
	thought: string;
	cancel?: () => void;
	/** Ends the request that is waiting for a handover (STEERME). */
	handover?: () => void;
	/** A STEERME prompt waits for our permission reply. */
	asking?: boolean;
	unknownSeen?: boolean;
	/** Called when a steer is refused: CONTINUE turns carry on and finish. */
	refused?: () => void;
	toolOnRefuse?: boolean;
}

const sessions = new Map<string, MockSession>();
/** Params of session/new, resume, load and prompt, in order; a "REPORT" prompt replies with them as JSON. */
const calls: { method: string; params: unknown }[] = [];
let nextId = 1;

function configOptions(s: MockSession): SessionConfigOption[] {
	return [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: s.model,
			options: [
				{ value: "fake-small", name: "Fake Small" },
				{ value: "fake-large", name: "Fake Large" },
					{ value: "prov/fake-small", name: "Prov Fake Small" },
					{ value: "prov/fake-large", name: "Prov Fake Large" },
					{ value: "google-ai-plan/gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
				],
			},
			{
				id: "thought_level",
				name: "Thought level",
				category: "thought_level",
				type: "select",
				currentValue: s.thought,
				options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
			},
		{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: s.mode,
			options: [
				{ value: "default", name: "Default" },
				{ value: "plan", name: "Plan" },
				{ value: "auto", name: "Auto" },
				{ value: "build", name: "Build" },
			],
		},
	];
}

// agy reports models with the effort in the id, while its model option lists base names.
const models = {
	availableModels: [
		{ modelId: "fake-small", name: "Fake Small" },
		{ modelId: "fake-large", name: "Fake Large" },
		...["low", "medium", "high"].map((e) => ({ modelId: `gemini-4-neon-${e}`, name: `Gemini 4 Neon (${e})` })),
	],
	currentModelId: "fake-small",
};

const newSession = (): MockSession => ({ model: "fake-small", mode: "default", thought: "high" });

const choice = (...titles: string[]) => titles.map((title, i) => ({ const: String(i + 1), title }));

function session(id: string): MockSession {
	const s = sessions.get(id);
	if (!s) throw RequestError.resourceNotFound(id);
	return s;
}

const stdout = Bun.stdout.writer();
const toClient = new WritableStream<Uint8Array>({
	write(chunk) {
		stdout.write(chunk);
		stdout.flush();
	},
});

const conn = agent({ name: "mock" })
	// MOCK_ACP_LOAD=1 advertises session/load: any "saved-*" id loads (replaying a message), others fail.
	// MOCK_ACP_IMAGE=1 advertises image prompts; images sent are echoed back as image chunks.
	// MOCK_ACP_RESUME=1 advertises session/resume: any "mock-*" or "saved-*" id resumes.
	.onRequest(methods.agent.initialize, () => ({
		protocolVersion: 1,
		agentCapabilities: {
			loadSession: !!process.env.MOCK_ACP_LOAD,
			// MOCK_ACP_SYSPROMPT=1 advertises agy's systemPrompt meta; MOCK_ACP_MCP is a list of http, sse.
			_meta: process.env.MOCK_ACP_SYSPROMPT ? { antigravity: { systemPrompt: { append: true } } } : undefined,
			mcpCapabilities: { http: !!process.env.MOCK_ACP_MCP?.includes("http"), sse: !!process.env.MOCK_ACP_MCP?.includes("sse") },
			promptCapabilities: { image: !!process.env.MOCK_ACP_IMAGE },
			sessionCapabilities: process.env.MOCK_ACP_RESUME ? { resume: {} } : undefined,
		},
	}))
	.onRequest(methods.agent.session.resume, ({ params }) => {
		calls.push({ method: "resume", params });
		if (!/^(mock|saved)-/.test(params.sessionId)) throw RequestError.resourceNotFound(params.sessionId);
		const s = newSession();
		sessions.set(params.sessionId, s);
		return { configOptions: configOptions(s), models };
	})
	.onRequest(methods.agent.session.load, async ({ params, client }) => {
		calls.push({ method: "load", params });
		if (!params.sessionId.startsWith("saved-")) throw RequestError.resourceNotFound(params.sessionId);
		const s = newSession();
		sessions.set(params.sessionId, s);
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } },
		});
		return { configOptions: configOptions(s), models };
	})
	.onRequest(methods.agent.session.new, ({ params }) => {
		calls.push({ method: "new", params });
		const sessionId = `mock-${nextId++}`;
		const s = newSession();
		sessions.set(sessionId, s);
		return { sessionId, configOptions: configOptions(s), models };
	})
	.onRequest(methods.agent.session.setConfigOption, ({ params }) => {
		const s = session(params.sessionId);
		if (params.configId === "model") s.model = String(params.value);
		else if (params.configId === "mode") s.mode = String(params.value);
		else if (params.configId === "thought_level") s.thought = String(params.value);
		else throw RequestError.invalidParams(undefined, `unknown configId: ${params.configId}`);
		return { configOptions: configOptions(s) };
	})
	.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
		const { sessionId } = params;
		const s = session(sessionId);
		const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
		const update = (u: SessionUpdate) => client.notify(methods.client.session.update, { sessionId, update: u });
		calls.push({ method: "prompt", params });
		if (text.includes("REPORT")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(calls.slice(0, -1)) } });
			return { stopReason: "end_turn" };
		}
		// "MCPCALL <server> <tool>": agy's call_mcp_tool, with a permission request, reporting its outcome.
		const mcp = /MCPCALL (\S+) (\S+)/.exec(text);
		if (mcp) {
			const rawInput = { ServerName: mcp[1], ToolName: mcp[2], Arguments: { topic: "fractions" } };
			const call = { toolCallId: "c1", name: "call_mcp_tool", title: `MCP Tool ${mcp[2]}`, kind: "execute", rawInput };
			await update({ sessionUpdate: "tool_call", ...call, status: "pending" } as never);
			const res = await client.request(methods.client.session.requestPermission, {
				sessionId,
				toolCall: call as never,
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			const ok = res.outcome.outcome === "selected" && res.outcome.optionId === "allow";
			await update({ sessionUpdate: "tool_call_update", toolCallId: "c1", title: call.title, status: ok ? "completed" : "failed", rawOutput: ok ? "exam opened" : "refused" } as never);
			return { stopReason: "end_turn" };
		}

		// A new prompt while a STEERME one waits takes the turn over: agy ends the earlier request at once.
		if (s.handover) {
			if (text.includes("REFUSE")) {
				s.refused?.();
				if (s.toolOnRefuse) await update({ sessionUpdate: "tool_call", toolCallId: "r1", title: "Read x", kind: "read", status: "completed" });
				throw RequestError.internalError(undefined, "a turn is already running");
			}
			s.handover();
			s.handover = undefined;
		}
		for (const b of params.prompt) if (b.type === "image") await update({ sessionUpdate: "agent_message_chunk", content: b });
		// "VERBATIM <text>": replies with exactly <text>.
		if (text.startsWith("VERBATIM ")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice("VERBATIM ".length) } });
			return { stopReason: "end_turn" };
		}
		// LIMITSTALL: writes a usage-limit line, then never ends the turn (it is left to the idle finish).
		if (text.includes("LIMITSTALL")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached. Resets in 1h." } });
			await new Promise<never>(() => {});
		}
		if (text.includes("DIE")) process.exit(3);
		// QUOTABOTH: out of quota under either agent.
		// UNKNOWN: agy's transient catalog failure, once per session.
		if (text.includes("UNKNOWN") && !s.unknownSeen) {
			s.unknownSeen = true;
			throw RequestError.internalError(undefined, "model x is not recognized as a known model");
		}
		// PLANLIMIT: OpenCode's plan quota is used up (agy answers normally); its message has no error code.
		if (text.includes("PLANLIMIT") && process.env.MOCK_AGENT === "opencode") {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 20h38m.` } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("QUOTABOTH")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model." } });
			return { stopReason: "end_turn" };
		}
		// QUOTA: agy's Gemini quota is used up (MOCK_AGENT=opencode, the other allowance, answers normally).
		if (text.includes("QUOTA") && !text.includes("QUOTATHROW") && process.env.MOCK_AGENT !== "opencode") {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model." } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("QUOTATHROW") && process.env.MOCK_AGENT !== "opencode") throw RequestError.internalError(undefined, "RESOURCE_EXHAUSTED: quota");
		if (text.includes("FAIL")) throw RequestError.internalError(undefined, "agy failed: boom");
		if (text.includes("APIERROR") || text.includes("PLAN ")) {
			// "PLAN <path>": a tool call touches that plan document. APIERROR: like agy when a model call fails
			// mid-turn, the error comes as reply text and the turn ends normally.
			const plan = /PLAN (\S+)/.exec(text)?.[1];
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading the diff." } });
			await update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read notes.txt", kind: "read", status: "completed", locations: plan ? [{ path: plan }] : undefined });
			if (text.includes("APIERROR")) await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("HANGCHILD")) {
			// Replies, then waits on a child process, ignoring session/cancel.
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "review" } });
			await Bun.spawn(["sleep", "1000"]).exited;
			return { stopReason: "cancelled" };
		}
		if (text.includes("HANG")) {
			// Replies, then never ends the turn, ignoring session/cancel.
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "review" } });
			await new Promise<never>(() => {});
		}
		if (text.includes("QUIET")) {
			await new Promise<void>((resolve) => (s.cancel = resolve));
			return { stopReason: "cancelled" };
		}
		if (text.includes("SLOW")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
			await new Promise<void>((resolve) => (s.cancel = resolve));
			return { stopReason: "cancelled" };
		}
		// A STEERME prompt that already carries a steer (a retry or fallback joins them with a blank line) just answers.
		if (text.includes("STEERME") && !text.includes("\n\n") && process.env.MOCK_AGENT !== "opencode") {
			// NOREPLY: no reply text before the handover.
			if (!text.includes("NOREPLY")) await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
			if (text.includes("STEERPERM")) {
				s.asking = true;
				const res = await client.request(methods.client.session.requestPermission, {
					sessionId,
					toolCall: { toolCallId: "p1", title: "ls", kind: "execute", rawInput: { CommandLine: "ls" } },
					options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				});
				s.asking = false;
				await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` perm: ${res.outcome.outcome}` } });
			}
			// Ready to be taken over only once nothing is pending, as a steer must come after the permission answer.
			const how = await new Promise<string>((resolve) => {
				s.handover = () => resolve("handover");
				s.cancel = () => resolve("cancelled");
				// CONTINUE: a refused steer leaves the turn going; it writes more (after TOOLAFTER, a tool call first) and ends.
				s.toolOnRefuse = text.includes("TOOLAFTER");
				s.refused = text.includes("CONTINUE") ? () => void setTimeout(() => resolve("continue"), 100) : undefined;
				setTimeout(() => resolve("timeout"), 10_000);
			});
			// HANDOVERERR: the superseded request ends in an error instead.
			if (how === "handover" && text.includes("HANDOVERERR")) throw RequestError.internalError(undefined, "superseded");
			if (how === "continue") await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " more" } });
			return { stopReason: how === "cancelled" ? "cancelled" : "end_turn" };
		}
		if (text.includes("ANSWER")) {
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer${s.asking ? " (before the permission reply)" : ""}: ${text.replace(/\s*Write your complete.*$/s, "")}` } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("SILENT")) await new Promise<never>(() => {});
		if (text.startsWith("PERM ")) {
			const [, kind, ...rest] = text.split(/\s+/);
			const arg = rest.join(" ").replace(/Write your complete.*$/s, "").trim();
			// manage_task <action> <task id>: agy's task management, titled with the bare tool name.
			const [action, taskId] = arg.split(" ");
			const manage = kind === "manage_task";
			const rawInput = manage ? { Action: action, TaskId: taskId } : kind === "execute" ? { CommandLine: arg } : { Path: arg };
			const res = await client.request(methods.client.session.requestPermission, {
				sessionId,
				toolCall: { toolCallId: "p1", title: manage ? "manage_task" : arg, kind: (manage ? "other" : kind) as "execute", rawInput },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "allow-always", name: "Allow always", kind: "allow_always" },
					{ optionId: "reject", name: "Reject", kind: "reject_once" },
				],
			});
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `perm: ${JSON.stringify(res.outcome)}` } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("INTERACT")) {
			const res = await client.request(methods.client.session.requestPermission, {
				sessionId,
				toolCall: { toolCallId: "interaction_1", title: "Which color?", kind: "other" },
				options: [
					{ optionId: "o1", name: "red", kind: "allow_once" },
					{ optionId: "o2", name: "blue", kind: "allow_once" },
				],
			});
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `interact: ${JSON.stringify(res.outcome)}` } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("ELICIT")) {
			if (text.includes("SAY")) await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "let me ask" } });
			// Keys come out of numeric order, like agy sorts them lexically (q1, q10, q2).
			const res = await client.request(methods.client.elicitation.create, {
				sessionId,
				mode: "form",
				message: "The agent has 3 questions.",
				requestedSchema: {
					type: "object",
					properties: {
						q1: { type: "string", title: "Favourite colour?", oneOf: choice("red", "green", "blue") },
						q1_other: { type: "string", title: "Other" },
						q10: { type: "string", title: "Tenth?", oneOf: choice("yes", "no") },
						q2: { type: "array", title: "Fruits?", items: { anyOf: choice("apple", "banana") } },
						q2_other: { type: "string", title: "Other" },
					},
				},
			} as never);
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `elicit: ${JSON.stringify(res)}` } });
			return { stopReason: "end_turn" };
		}
		if (text.includes("OCTOOLS")) {
			// OpenCode's shape: the result in content, only metadata (and a failure's error) in rawOutput.
			await update({ sessionUpdate: "tool_call", toolCallId: "o1", title: "git status", kind: "execute", status: "pending", rawInput: { command: "git status" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "o1", status: "completed", content: [{ type: "content", content: { type: "text", text: "On branch main" } }], rawOutput: { metadata: { status: "completed", truncated: false, exit: 0 } } });
			await update({ sessionUpdate: "tool_call", toolCallId: "o2", title: "read", kind: "read", status: "pending", rawInput: { filePath: "/x/missing.ts" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "o2", status: "failed", content: [{ type: "content", content: { type: "text", text: "" } }], rawOutput: { metadata: { truncated: false }, error: "File not found: /x/missing.ts" } });
			const meta = { metadata: { status: "completed", truncated: false, exit: 0 } };
			await update({ sessionUpdate: "tool_call", toolCallId: "o3", title: "true", kind: "execute", status: "pending", rawInput: { command: "true" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "o3", status: "completed", content: [], rawOutput: meta });
			await update({ sessionUpdate: "tool_call", toolCallId: "o4", title: "read", kind: "read", status: "pending", rawInput: { filePath: "/x/a.png" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "o4", status: "completed", content: [{ type: "content", content: { type: "text", text: "Image read" } }, { type: "content", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } }], rawOutput: meta });
			// Text that looks like agy's tool JSON is OpenCode's plain output, not a summary.
			await update({ sessionUpdate: "tool_call", toolCallId: "o5", title: "cat summary.json", kind: "execute", status: "pending", rawInput: { command: "cat summary.json" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "o5", status: "completed", content: [{ type: "content", content: { type: "text", text: '{"toolSummary": "List files", "output": "a.ts"}' } }], rawOutput: meta });
			return { stopReason: "end_turn" };
		}
		if (text.includes("MANAGELATE")) {
			// agy 1.5.30: manage_task completes with no output; the result lands in a step file a moment later (here: the first call's is already there).
			const steps = `${process.env.HOME}/.gemini/antigravity-cli/brain/mk/.system_generated/steps`;
			await Bun.write(`${steps}/3/output.txt`, "Task: mk/task-2\nStatus: RUNNING\nLog output:\ntick 1\n\nLast progress: 0s ago\n");
			for (const [id, action, step] of [["m1", "status", 0], ["m2", "kill", 5]] as const) {
				await update({ sessionUpdate: "tool_call", toolCallId: id, title: "Run manage_task", kind: "other", status: "in_progress", rawInput: { Action: action, TaskId: "mk/task-2" } });
				await update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
				if (step) setTimeout(() => Bun.write(`${steps}/${step}/output.txt`, 'Task "mk/task-2" cancelled.'), 150);
			}
			await new Promise((r) => setTimeout(r, 700));
			return { stopReason: "end_turn" };
		}
		if (text.includes("MANAGEEND")) {
			// The call completes and the turn ends before agy writes the step file.
			const steps = `${process.env.HOME}/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/steps`;
			await update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Run manage_task", kind: "other", status: "in_progress", rawInput: { Action: "list" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed" });
			setTimeout(() => Bun.write(`${steps}/8/output.txt`, "No background tasks are currently running."), 300);
			return { stopReason: "end_turn" };
		}
		if (text.includes("BGTASK")) {
			// agy's backgrounded command and a manage_task call, their input only on the first update (later ones are deltas).
			await update({ sessionUpdate: "tool_call", toolCallId: "x1", title: "Run tests", kind: "execute", status: "pending", rawInput: { CommandLine: "pnpm test", WaitMsBeforeAsync: 100 } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "x1", status: "completed", content: [{ type: "content", content: { type: "text", text: "```\npnpm test\n```" } }] });
			await update({ sessionUpdate: "tool_call", toolCallId: "m1", title: "manage_task", kind: "other", status: "pending", rawInput: { Action: "status", TaskId: "c/task-3" } });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "m1", title: "manage_task", status: "in_progress" });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "m1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Task: c/task-3\nStatus: RUNNING" } }] });
			return { stopReason: "end_turn" };
		}
		if (text.includes("SCHEDBAD")) {
			// The input arrives only with the failed update.
			const rawInput = { DurationSeconds: 10, IsDaemon: true, Prompt: "hi" };
			await update({ sessionUpdate: "tool_call", toolCallId: "s3", name: "schedule", title: "Run schedule", kind: "other", status: "pending" } as never);
			await update({ sessionUpdate: "tool_call_update", toolCallId: "s3", title: "Run schedule", rawInput, status: "failed", rawOutput: "IsDaemon cannot be used with DurationSeconds" });
			return { stopReason: "end_turn" };
		}
		if (text.includes("SCHEDLATE")) {
			// The input arrives only on a later update; the completion update omits it.
			const rawInput = { DurationSeconds: 8, Prompt: "timer check", TimerCondition: "never" };
			await update({ sessionUpdate: "tool_call", toolCallId: "s2", name: "schedule", title: "Run schedule", kind: "other", status: "in_progress" } as never);
			await update({ sessionUpdate: "tool_call_update", toolCallId: "s2", title: "Run schedule", rawInput });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "s2", title: "Run schedule", status: "completed" });
			return { stopReason: "end_turn" };
		}
		if (text.includes("SCHEDULE")) {
			// agy's schedule tool: in progress until the timer fires; the title is generic and the update repeats the input.
			const rawInput = { DurationSeconds: 8, Prompt: "timer check", TimerCondition: "never" };
			await update({ sessionUpdate: "tool_call", toolCallId: "s1", name: "schedule", title: "Run schedule", kind: "other", status: "in_progress", rawInput } as never);
			await update({ sessionUpdate: "tool_call_update", toolCallId: "s1", title: "Run schedule", status: "completed" });
			return { stopReason: "end_turn" };
		}
		if (text.startsWith("LATEPATH ")) {
			// An edit whose path arrives in a later update that leaves out the kind.
			await update({ sessionUpdate: "tool_call", toolCallId: "e1", title: "edit", kind: "edit", status: "pending" });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "e1", title: "edit", locations: [{ path: text.slice(9) }], status: "in_progress" });
			await update({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed" });
			return { stopReason: "end_turn" };
		}
		if (text.includes("TOOLS")) {
			const calls = [
				{ toolCallId: "a", title: "read_file", kind: "read" as const, locations: [{ path: "/x/a.ts" }] },
				{ toolCallId: "b", title: "read_file", kind: "read" as const, locations: [{ path: "/x/b.ts" }] },
				{ toolCallId: "c", title: "Run ls", kind: "execute" as const },
			];
			for (const c of calls) {
				await update({ sessionUpdate: "tool_call", ...c, status: "in_progress" });
				await update({ sessionUpdate: "tool_call_update", toolCallId: c.toolCallId, status: "completed" });
			}
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
			await update({ sessionUpdate: "tool_call", toolCallId: "d", title: "Run x", kind: "execute", status: "in_progress" });
			await update({ sessionUpdate: "tool_call", toolCallId: "e", title: "Edit", kind: "edit", locations: [{ path: "/x/a.ts" }], status: "in_progress" });
			return { stopReason: "end_turn" };
		}
		await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } });
		const tool = { toolCallId: "t1", title: "Read notes.txt", kind: "read" as const, locations: [{ path: "/x/notes.txt" }] };
		await update({ sessionUpdate: "tool_call", ...tool, status: "pending" });
		await update({ sessionUpdate: "tool_call", ...tool, status: "in_progress" });
		await update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
		await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo: ${text}` } });
		await update({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: ` [model=${s.model} thought=${s.thought} mode=${s.mode} session=${sessionId}]` },
		});
		return { stopReason: "end_turn" };
	})
	.onNotification(methods.agent.session.cancel, ({ params }) => {
		sessions.get(params.sessionId)?.cancel?.();
	})
	.connect(ndJsonStream(toClient, Bun.stdin.stream()));

conn.closed.finally(() => process.exit(0));
