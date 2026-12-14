// Token usage per Claude API response, read off the Agent SDK's message stream.

/** One Claude API response's model and token counts. */
export type ApiUsage = {
	/** The model that answered (as the API reports it, e.g. "claude-opus-5-5"). */
	model: string;
	/** Input tokens that were neither written to nor read from the prompt cache. */
	input: number;
	/** Output tokens, final unless the response was cut off (then what was known). */
	output: number;
	/** Input tokens written to the prompt cache (`cache_creation_input_tokens`). */
	cacheWrite: number;
	/** Input tokens read from the prompt cache (`cache_read_input_tokens`). */
	cacheRead: number;
} & (
	| {
			/** The Agent tool call that started the subagent that made the response; absent for the main agent. */
			parentId?: string;
			unattributed?: never;
	  }
	| {
			/** True for counts the response stream did not show: subagents' output beyond their snapshots and the CLI's own
			 *  side calls (tool summaries and the like). Reported once per model at a turn's result, with no parentId. */
			unattributed: true;
			parentId?: never;
	  }
);

/** The counts of the SDK's `result.modelUsage` entries, which are cumulative over the CLI session. */
interface ModelUsageEntry {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
}
type Counts = Pick<ApiUsage, "input" | "output" | "cacheWrite" | "cacheRead">;
type ModelCounts = Record<string, Counts>;
const FIELDS = ["input", "output", "cacheWrite", "cacheRead"] as const;
const zero = (): Counts => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

/** `result.modelUsage` as per-model counts. */
export function modelCounts(modelUsage: Record<string, ModelUsageEntry> | undefined): ModelCounts {
	const out: ModelCounts = {};
	for (const [model, u] of Object.entries(modelUsage ?? {})) {
		out[model] = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheWrite: u.cacheCreationInputTokens ?? 0, cacheRead: u.cacheReadInputTokens ?? 0 };
	}
	return out;
}

/** Adds a reported response to a per-model sum. */
function addCounts(sum: ModelCounts, u: ApiUsage): void {
	const c = (sum[u.model] ??= zero());
	for (const f of FIELDS) c[f] += u[f];
}

/** Per-model `current - base - reported`, unclamped, over every model any of them names (a model missing from a side
 *  counts as zero), so a model of the baseline that is missing or lower in `current` comes out negative. */
function growth(current: ModelCounts, base: ModelCounts | undefined, reported: ModelCounts): ModelCounts {
	const out: ModelCounts = {};
	for (const model of new Set([...Object.keys(current), ...Object.keys(base ?? {}), ...Object.keys(reported)])) {
		const g = zero();
		for (const f of FIELDS) g[f] = (current[model]?.[f] ?? 0) - (base?.[model]?.[f] ?? 0) - (reported[model]?.[f] ?? 0);
		out[model] = g;
	}
	return out;
}

/**
 * What a turn used that its response reports did not show (subagents' output beyond their snapshots, the CLI's own side
 * calls), per model, as ApiUsage entries marked `unattributed`. `current` is the result's modelUsage, `reported` what the
 * reports since the previous result summed to.
 *
 * The CLI's modelUsage is cumulative over one CLI process, but whether a later query (a resumed session) starts from
 * the session's earlier totals or from zero varies, so it is inferred:
 * - `queryPrev`: this query's previous result. Within a query counts are definitely cumulative: remainder = current -
 *   queryPrev - reported.
 * - First result of a query: with `session` (the cumulative counts at the last result of the session) known, the
 *   restored reading current - session - reported is taken if no field of it is negative (for any model of either
 *   side); otherwise the totals were not restored (the reports of top-level responses already cover the visible
 *   counts, which makes the restored reading negative) and the remainder is current - reported. With `session` unknown
 *   the second reading is taken only when it looks plausible (hidden calls barely touch the prompt cache: the
 *   remainder's cache counts do not exceed the reported ones), else nothing is reported, since restored totals would be
 *   counted as new.
 * A turn cancelled before its result is caught up by the next result of the same query, or by the next query's when
 * its totals were restored; otherwise its hidden part is lost.
 */
function unattributedUsage(current: ModelCounts, state: { queryPrev?: ModelCounts; session?: ModelCounts }, reported: ModelCounts): ApiUsage[] {
	let rest: ModelCounts | undefined;
	if (state.queryPrev) rest = growth(current, state.queryPrev, reported);
	else {
		const restored = state.session && growth(current, state.session, reported);
		if (restored && Object.values(restored).every((g) => FIELDS.every((f) => g[f] >= 0))) rest = restored;
		else {
			const fresh = growth(current, undefined, reported);
			if (state.session || Object.entries(fresh).every(([m, g]) => g.cacheRead <= (reported[m]?.cacheRead ?? 0) && g.cacheWrite <= (reported[m]?.cacheWrite ?? 0))) rest = fresh;
		}
	}
	const out: ApiUsage[] = [];
	for (const [model, g] of Object.entries(rest ?? {})) {
		const c = { input: Math.max(0, g.input), output: Math.max(0, g.output), cacheWrite: Math.max(0, g.cacheWrite), cacheRead: Math.max(0, g.cacheRead) };
		if (FIELDS.some((f) => c[f] > 0)) out.push({ model, ...c, unattributed: true });
	}
	return out;
}

interface RawUsage {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	cache_read_input_tokens?: number | null;
}

/**
 * Turns SDK messages into one {@link ApiUsage} per API response, and keeps the books that tell what they did not show.
 *
 * Two sources describe a response, neither complete alone:
 * - `stream_event`s (with includePartialMessages), delivered for the main agent only (a real query shows a subagent's
 *   never arrive): `message_start` carries the input and cache counts and the model, `message_delta` the final output
 *   count, `message_stop` ends the response, which is reported then. This is exact.
 * - `assistant` messages: the CLI emits one per content block, all sharing `message.id`, and their `usage` is a
 *   snapshot taken before `message_delta` (the SDK types say "message.usage is not final"), so output_tokens can be
 *   partial. They are the only source for a subagent, so they are deduplicated by id keeping the largest count per
 *   field, and reported once the response is known to be over: when the same agent starts another response (a new id,
 *   also after a fallback-model retry), when a tool result for it arrives, or at the end of the turn or its
 *   cancellation ({@link flush}).
 * A response reported from its stream is never reported again when a later assistant message repeats its id.
 * What neither source shows (subagents' output beyond their snapshots, the CLI's own side calls) is only in the result
 * message's `modelUsage`; {@link result} reports it, see {@link unattributedUsage}.
 *
 * One tracker serves a backend's session; {@link startQuery} gives each query its own {@link QueryUsage}, which
 * assembles that query's responses and knows its previous result, so a cancelled query still winding down never
 * touches the next one's. The session baseline and the counts reported since the last result are the tracker's and
 * carry over between queries ({@link reset}, {@link invalidate} and {@link restore} say what happened to the session).
 */
export class ApiUsageTracker {
	// Per session: the cumulative counts as of its last result (undefined when unknown), and what was reported since
	// then, across queries (a cancelled turn has no result).
	private session: ModelCounts | undefined;
	private reported: ModelCounts = {};

	/** `baselineKnown`: the session starts from zero (false for a resumed one, whose earlier totals are unknown). */
	constructor(
		private report: (u: ApiUsage) => void,
		baselineKnown = true,
	) {
		this.session = baselineKnown ? {} : undefined;
	}

	/** A query begins: its responses and its result counts are tracked by the returned object. */
	startQuery(): QueryUsage {
		return new QueryUsage(this);
	}

	/** A fresh session: its totals start from zero. */
	reset(): void {
		this.session = {};
		this.reported = {};
	}

	/** The session's totals are unknown (resumed without a baseline, forked, or the session id changed). */
	invalidate(): void {
		this.session = undefined;
		this.reported = {};
	}

	/** The session's baseline now, to {@link restore} when a failed attempt is reverted. */
	snapshot(): ModelCounts | undefined {
		return this.session;
	}

	/** Puts a {@link snapshot} back: the attempts' results counted against another session. */
	restore(snapshot: ModelCounts | undefined): void {
		this.session = snapshot;
		this.reported = {};
	}

	/** @internal A response a query assembled: counted and reported. */
	response(e: ApiUsage): void {
		addCounts(this.reported, e);
		this.send(e);
	}

	/** @internal A query's result with real counts: reports the remainder and moves the session baseline. */
	settle(current: ModelCounts, queryPrev: ModelCounts | undefined): void {
		const rest = unattributedUsage(current, { queryPrev, session: this.session }, this.reported);
		this.session = current;
		this.reported = {};
		for (const u of rest) this.send(u);
	}

	private send(u: ApiUsage): void {
		try {
			this.report(u);
		} catch {
			// A failing consumer must not break the turn.
		}
	}
}

/** One query's share of an {@link ApiUsageTracker}: the responses being assembled, those already reported, and the
 *  query's previous result. */
export class QueryUsage {
	private pending = new Map<string, ApiUsage>();
	private done = new Set<string>();
	private prev: ModelCounts | undefined;

	constructor(private tracker: ApiUsageTracker) {}

	/** A `stream_event`'s event. */
	stream(event: { type: string; message?: { id?: string; model?: string; usage?: RawUsage }; usage?: RawUsage }, parentId: string | null): void {
		if (event.type === "message_start" && event.message?.id) {
			if (this.done.has(event.message.id)) return;
			this.start(event.message.id, event.message.model ?? "", event.message.usage, parentId);
			return;
		}
		// message_delta carries no id: it belongs to the response being streamed by that agent.
		const current = [...this.pending].findLast(([, e]) => (e.parentId ?? null) === parentId);
		if (!current) return;
		if (event.type === "message_delta") merge(current[1], event.usage);
		else if (event.type === "message_stop") this.emit(current[0]);
	}

	/** An `assistant` message: its `message.id`, model and usage snapshot. */
	assistant(message: { id: string; model: string; usage?: RawUsage }, parentId: string | null): void {
		if (this.done.has(message.id)) return;
		// A synthetic message (an API error shown as a reply) made no model call.
		if (message.model === "<synthetic>") return;
		this.start(message.id, message.model, message.usage, parentId);
	}

	/** A tool result for an agent's call arrived: its last response is over. */
	toolResult(parentId: string | null): void {
		this.flush(parentId);
	}

	/** Reports the responses not known to be finished: all of them, or one agent's. */
	flush(parentId?: string | null): void {
		for (const [id, e] of this.pending) {
			if (parentId === undefined || (e.parentId ?? null) === parentId) this.emit(id);
		}
	}

	/**
	 * A result arrived with the CLI's cumulative `modelUsage`: flushes the open responses and reports, per model, what
	 * the counts grew by beyond what the responses reported, then moves the baselines.
	 *
	 * A result with empty or all-zero counts (a crashed, failed or cancelled run's result may carry a zeroed total, as
	 * with the session cost) says nothing: it leaves the session baseline, the query's previous result and the reported
	 * counts alone. A failed result with real counts (error_max_turns, say) does count: the tokens were spent, and its
	 * counts are the CLI's cumulative ones like any other's.
	 */
	result(modelUsage: Record<string, ModelUsageEntry> | undefined): void {
		this.flush();
		const current = modelCounts(modelUsage);
		if (Object.values(current).every((c) => FIELDS.every((f) => c[f] === 0))) return;
		this.tracker.settle(current, this.prev);
		this.prev = current;
	}

	private start(id: string, model: string, usage: RawUsage | undefined, parentId: string | null): void {
		let e = this.pending.get(id);
		if (!e) {
			// The same agent starting a new response: its earlier ones are over (a stream cut off, a fallback retry).
			for (const [otherId, other] of this.pending) if ((other.parentId ?? null) === parentId) this.emit(otherId);
			e = { model, ...zero(), ...(parentId && { parentId }) };
			this.pending.set(id, e);
		}
		if (model) e.model = model;
		merge(e, usage);
	}

	private emit(id: string): void {
		const e = this.pending.get(id);
		if (!e) return;
		this.pending.delete(id);
		this.done.add(id);
		if (!e.model && !(e.input || e.output || e.cacheWrite || e.cacheRead)) return;
		this.tracker.response(e);
	}
}

/** Counts only grow within a response: a snapshot taken early must not lower a later, fuller one. */
function merge(e: ApiUsage, u: RawUsage | undefined): void {
	if (!u) return;
	e.input = Math.max(e.input, u.input_tokens ?? 0);
	e.output = Math.max(e.output, u.output_tokens ?? 0);
	e.cacheWrite = Math.max(e.cacheWrite, u.cache_creation_input_tokens ?? 0);
	e.cacheRead = Math.max(e.cacheRead, u.cache_read_input_tokens ?? 0);
}
