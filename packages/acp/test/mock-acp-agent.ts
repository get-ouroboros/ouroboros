// Minimal ACP agent over stdio for tests. Prompts containing SLOW wait for session/cancel,
// QUIET do the same without replying first (like agy before it has started the conversation),
// FAIL return a JSON-RPC error, DIE make the process exit mid-turn,
// HANG/HANGCHILD reply then never finish (HANGCHILD waits on a child process), ignoring cancel.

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
	cancel?: () => void;
}

const sessions = new Map<string, MockSession>();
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
			],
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
			],
		},
	];
}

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
	.onRequest(methods.agent.initialize, () => ({
		protocolVersion: 1,
		agentCapabilities: { loadSession: !!process.env.MOCK_ACP_LOAD, promptCapabilities: { image: !!process.env.MOCK_ACP_IMAGE } },
	}))
	.onRequest(methods.agent.session.load, async ({ params, client }) => {
		if (!params.sessionId.startsWith("saved-")) throw RequestError.resourceNotFound(params.sessionId);
		const s: MockSession = { model: "fake-small", mode: "default" };
		sessions.set(params.sessionId, s);
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } },
		});
		return { configOptions: configOptions(s) };
	})
	.onRequest(methods.agent.session.new, () => {
		const sessionId = `mock-${nextId++}`;
		const s: MockSession = { model: "fake-small", mode: "default" };
		sessions.set(sessionId, s);
		return { sessionId, configOptions: configOptions(s) };
	})
	.onRequest(methods.agent.session.setConfigOption, ({ params }) => {
		const s = session(params.sessionId);
		if (params.configId === "model") s.model = String(params.value);
		else if (params.configId === "mode") s.mode = String(params.value);
		else throw RequestError.invalidParams(undefined, `unknown configId: ${params.configId}`);
		return { configOptions: configOptions(s) };
	})
	.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
		const { sessionId } = params;
		const s = session(sessionId);
		const text = params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
		const update = (u: SessionUpdate) => client.notify(methods.client.session.update, { sessionId, update: u });

		for (const b of params.prompt) if (b.type === "image") await update({ sessionUpdate: "agent_message_chunk", content: b });
		if (text.includes("DIE")) process.exit(3);
		if (text.includes("FAIL")) throw RequestError.internalError(undefined, "agy failed: boom");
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
		if (text.includes("ASK")) {
			// agy's ask_question: shown as a tool call; agy runs headless, so the turn just ends.
			const rawInput = { questions: [{ question: "Which color?", options: ["red", "blue"], is_multi_select: false }], toolSummary: "Color choice" };
			await update({ sessionUpdate: "tool_call", toolCallId: "q1", title: "Which color?", kind: "other", status: "completed", rawInput });
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "asked" } });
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
			content: { type: "text", text: ` [model=${s.model} mode=${s.mode} session=${sessionId}]` },
		});
		return { stopReason: "end_turn" };
	})
	.onNotification(methods.agent.session.cancel, ({ params }) => {
		sessions.get(params.sessionId)?.cancel?.();
	})
	.connect(ndJsonStream(toClient, Bun.stdin.stream()));

conn.closed.finally(() => process.exit(0));
