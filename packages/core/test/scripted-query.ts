// A ClaudeBackend whose queries are scripted by the test instead of running the CLI.

import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";

type System = Extract<SDKMessage, { type: "system" }>;
export const sys = (m: Record<string, unknown>) => ({ type: "system", uuid: "u", session_id: "s", ...m }) as unknown as System;

export const result = { type: "result", subtype: "success", is_error: false, total_cost_usd: 0, modelUsage: {}, result: "", stop_reason: "end_turn", session_id: "s" };

/** A scripted query: it yields the messages pushed (or preloaded) by the test once it has read the prompt, then waits
 *  for more until closed. */
export class ScriptedQuery {
	private queue: SDKMessage[] = [];
	private wake?: () => void;
	private closed = false;
	stopped: string[] = [];
	/** Uuids asked to be withdrawn through cancelAsyncMessage, which answers `cancelResult`. */
	cancelAsked: string[] = [];
	cancelResult = true;
	private prompts: AsyncIterator<SDKUserMessage>;
	constructor(prompt: AsyncIterable<SDKUserMessage>) {
		this.prompts = prompt[Symbol.asyncIterator]();
	}
	/** The next message sent into the query after the prompt (a steer), as the CLI would read it. */
	async nextPrompt(): Promise<SDKUserMessage> {
		return (await this.prompts.next()).value;
	}
	push(...m: Record<string, unknown>[]) {
		this.queue.push(...(m as unknown as SDKMessage[]));
		this.wake?.();
	}
	async *gen(): AsyncGenerator<SDKMessage> {
		const first = await this.prompts.next();
		const uuid = first.value?.uuid;
		while (!this.closed) {
			const m = this.queue.shift();
			// A result answers the prompt, as the CLI's does; a test sets user_message_uuid itself (even to undefined) to differ.
			if (m?.type === "result" && uuid && !("user_message_uuid" in m)) yield { ...m, user_message_uuid: uuid };
			else if (m) yield m;
			else await new Promise<void>((r) => (this.wake = r));
		}
	}
	[Symbol.asyncIterator]() {
		return this.gen();
	}
	async interrupt() {}
	async cancelAsyncMessage(uuid: string) {
		this.cancelAsked.push(uuid);
		return this.cancelResult;
	}
	async stopTask(id: string) {
		this.stopped.push(id);
	}
	close() {
		this.closed = true;
		this.wake?.();
	}
}

/** A builder backend on scripted queries. `scripts`: messages preloaded into each turn's query, one list per send();
 *  without them the test pushes messages into `q` once `ready`. */
export class Scripted extends ClaudeBackend {
	q?: ScriptedQuery;
	ready!: Promise<void>;
	private onReady!: () => void;
	/** `taskSettleMs` shortens the wait for a woken model (TASK_SETTLE_MS). */
	constructor(
		{ taskSettleMs, ...extra }: Partial<ClaudeBackendOptions> & { taskSettleMs?: number } = {},
		private scripts: Record<string, unknown>[][] = [],
	) {
		super({ role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false, yolo: true, ...extra });
		if (taskSettleMs !== undefined) this.taskSettleMs = taskSettleMs;
		this.ready = new Promise((r) => (this.onReady = r));
	}
	protected override startQuery(prompt: AsyncIterable<SDKUserMessage>, _options: Options): Query {
		this.q = new ScriptedQuery(prompt);
		this.q.push(...(this.scripts.shift() ?? []));
		this.onReady();
		return this.q as unknown as Query;
	}
}
