// Context budget: how much of an agent's context window the conversation uses. Pure helpers shared by the
// backends (parsing) and the page (display).

/** Tokens the conversation takes up, out of the model's context window. */
export interface ContextUsage {
	used: number;
	size: number;
	/** How the last response's count splits up (Claude only). */
	tokens?: ContextTokens;
	/** What fills the window by category ("System prompt", "System tools", "Messages", ...), from the SDK's
	 *  /context data at the end of a turn (Claude only). */
	categories?: ContextCategory[];
}

/** The last response's token counts: fresh input, cache-written input, cache-read input and output. */
export interface ContextTokens {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
}

export interface ContextCategory {
	name: string;
	tokens: number;
}

const count = (v: number | null | undefined) => (typeof v === "number" && v > 0 ? v : 0);

/** The parts contextUsed() adds up, with absent counts as 0. */
export function contextTokens(u: MessageTokens | null | undefined): ContextTokens | undefined {
	if (contextUsed(u) === undefined) return undefined;
	return { input: count(u!.input_tokens), cacheWrite: count(u!.cache_creation_input_tokens), cacheRead: count(u!.cache_read_input_tokens), output: count(u!.output_tokens) };
}

/** The rows of a context breakdown, largest share first: categories when known, else the last response's tokens. */
export function contextBreakdown(c: ContextUsage): ContextCategory[] {
	if (c.categories?.length) return c.categories.filter((x) => x.tokens > 0);
	const t = c.tokens;
	if (!t) return [];
	return [
		{ name: "Cached input (read)", tokens: t.cacheRead },
		{ name: "Cached input (written)", tokens: t.cacheWrite },
		{ name: "Uncached input", tokens: t.input },
		{ name: "Output", tokens: t.output },
	].filter((x) => x.tokens > 0);
}

export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const LONG_CONTEXT_WINDOW = 1_000_000;

/** Token counts on an Anthropic API message's usage (fields may be null or absent). */
export interface MessageTokens {
	input_tokens?: number | null;
	output_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	cache_read_input_tokens?: number | null;
}

/** Context taken by the conversation after a response: everything sent (fresh, cache-written and cache-read input)
 *  plus what the model wrote, which the next request will carry. Undefined when the usage has no counts. */
export function contextUsed(u: MessageTokens | null | undefined): number | undefined {
	if (!u) return undefined;
	const parts = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens];
	if (parts.every((n) => typeof n !== "number")) return undefined;
	return parts.reduce<number>((sum, n) => sum + (typeof n === "number" && n > 0 ? n : 0), 0);
}

/** The context window for a model: the one the SDK reported for it (a result's modelUsage, keyed by model id),
 *  else a guess from the id. A "[1m]" suffix (e.g. "opus[1m]", "claude-sonnet-4-5[1m]") selects the 1M window. */
export function contextWindow(model: string, modelUsage?: Record<string, { contextWindow?: number }>): number {
	const reported = modelUsage && pickWindow(model, modelUsage);
	if (reported) return reported;
	return /\[1m\]/i.test(model) ? LONG_CONTEXT_WINDOW : DEFAULT_CONTEXT_WINDOW;
}

const validWindow = (w: unknown): w is number => typeof w === "number" && w > 0;

function pickWindow(model: string, modelUsage: Record<string, { contextWindow?: number }>): number | undefined {
	const exact = modelUsage[model]?.contextWindow;
	if (validWindow(exact)) return exact;
	// Keys are full model ids while ours may be an alias ("opus"): take the largest window reported, since auxiliary
	// models (e.g. a small model used for summaries) never have a larger one than the main model.
	const windows = Object.values(modelUsage).map((m) => m.contextWindow).filter(validWindow);
	return windows.length ? Math.max(...windows) : undefined;
}

export type ContextLevel = "ok" | "warn" | "danger";

/** Percentage used, 0-100 (clamped), rounded. */
export function contextPercent(c: ContextUsage): number {
	if (!(c.size > 0)) return 0;
	return Math.max(0, Math.min(100, Math.round((c.used / c.size) * 100)));
}

export function contextLevel(c: ContextUsage): ContextLevel {
	const ratio = c.size > 0 ? c.used / c.size : 0;
	return ratio >= 0.9 ? "danger" : ratio >= 0.7 ? "warn" : "ok";
}

/** Compact token count: 950, 84k, 1.2M. */
export function formatTokens(n: number): string {
	if (n < 1000) return String(Math.round(n));
	if (n < 999_500) return `${Math.round(n / 1000)}k`;
	const m = n / 1_000_000;
	return `${Number.isInteger(Math.round(m * 10) / 10) ? Math.round(m) : (Math.round(m * 10) / 10).toFixed(1)}M`;
}

/** e.g. "84k / 200k tokens of context used". */
export function contextTitle(c: ContextUsage): string {
	return `${formatTokens(c.used)} / ${formatTokens(c.size)} tokens of context used`;
}
