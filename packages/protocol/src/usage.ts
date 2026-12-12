// Plan usage limits (rate-limit windows) per backend, and how fast they are being used up.
// Kept free of Bun/node imports: the page (packages/web) uses this file too.

export type UsageWindowKind = "5h" | "weekly";

export interface UsageWindow {
	window: UsageWindowKind;
	/** 0..1 */
	usedFraction: number;
	/** Epoch ms; undefined when no window is active (nothing used yet). */
	resetsAt?: number;
}

export interface UsageGroup {
	name: string;
	windows: UsageWindow[];
	/** The group the pane's current model counts against. */
	current?: boolean;
}

export interface Usage {
	windows: UsageWindow[];
	/** Every limit group the provider reports; the current one first. */
	groups?: UsageGroup[];
	/** Epoch ms of the reading. */
	fetchedAt?: number;
	/** What the windows apply to, e.g. agy's "Gemini Models". */
	label?: string;
	/** Fallback when plan limits are unavailable: the session's spend so far. */
	sessionCostUsd?: number;
}

export const WINDOW_MS: Record<UsageWindowKind, number> = { "5h": 5 * 3600_000, weekly: 7 * 24 * 3600_000 };

const asWindow = (w: unknown): UsageWindowKind | undefined => {
	const s = String(w ?? "").toLowerCase();
	return s === "5h" || s === "five_hour" ? "5h" : s === "weekly" || s === "7d" || s === "seven_day" ? "weekly" : undefined;
};

/** Epoch ms of an ISO time; undefined for missing, invalid or epoch 0 (no active window). */
const resetMs = (iso: unknown): number | undefined => {
	const t = typeof iso === "string" ? Date.parse(iso) : NaN;
	return Number.isFinite(t) && t > 0 ? t : undefined;
};

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** `agy usage --json` output -> the group matching `model` (by id words in its name/description; else the first). */
export function parseAgyUsage(json: unknown, model: string): Usage | undefined {
	const groups = (json as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
	if (!Array.isArray(groups) || !groups.length) return undefined;
	const words = norm(model).split(" ");
	// "gemini-4-neon-medium" matches "Gemini 4 Neon": the longest leading run of id words found in the group text.
	const score = (g: { name?: unknown; description?: unknown }) => {
		const hay = ` ${norm(`${g.name ?? ""} ${g.description ?? ""}`)} `;
		for (let n = words.length; n > 0; n--) if (hay.includes(` ${words.slice(0, n).join(" ")} `)) return n;
		return 0;
	};
	let best = groups[0];
	let bestScore = 0;
	for (const g of groups) {
		const s = score(g ?? {});
		if (s > bestScore) [best, bestScore] = [g, s];
	}
	const out: UsageGroup[] = [];
	for (const g of groups) {
		if (!g || typeof g !== "object") continue;
		const name = typeof g.name === "string" ? g.name : "";
		const group: UsageGroup = { name, windows: agyBuckets(g.buckets) };
		if (g === best) out.unshift({ ...group, current: true });
		else out.push(group);
	}
	return { windows: agyBuckets(best?.buckets), label: typeof best?.name === "string" ? best.name : undefined, groups: out };
}

function agyBuckets(buckets: unknown): UsageWindow[] {
	const windows: UsageWindow[] = [];
	for (const b of (Array.isArray(buckets) ? buckets : []) as Record<string, unknown>[]) {
		const window = asWindow(b?.window);
		if (!window || typeof b.remaining_fraction !== "number" || windows.some((w) => w.window === window)) continue;
		windows.push({ window, usedFraction: clamp01(1 - b.remaining_fraction), resetsAt: resetMs(b.reset_time) });
	}
	return sortWindows(windows);
}

/** The Claude Agent SDK's usage reply (`rate_limits.five_hour/seven_day`, utilization 0-100). */
export function parseClaudeUsage(r: unknown, model?: string): Usage | undefined {
	type Limit = { utilization?: number | null; resets_at?: string | null };
	const o = r as { rate_limits?: (Record<string, unknown> & { model_scoped?: (Limit & { display_name?: string })[] }) | null };
	const windows: UsageWindow[] = [];
	const extra = new Map<string, UsageWindow[]>();
	for (const [key, raw] of Object.entries(o?.rate_limits ?? {})) {
		const v = raw as Limit | null;
		const m = /^(five_hour|seven_day)(?:_(\w+))?$/.exec(key);
		const window = m ? asWindow(m[1]) : asWindow(key);
		if (!window || typeof v?.utilization !== "number") continue;
		const w: UsageWindow = { window, usedFraction: clamp01(v.utilization / 100), resetsAt: resetMs(v.resets_at) };
		const suffix = m?.[2];
		if (!suffix) windows.push(w);
		else extra.set(suffix, [...(extra.get(suffix) ?? []), w]);
	}
	if (!windows.length) return undefined;
	const sorted = sortWindows(windows);
	const groups: UsageGroup[] = [{ name: "All models", windows: sorted, current: true }];
	const id = (model ?? "").toLowerCase();
	for (const [suffix, ws] of extra) {
		const words = suffix.replace(/_/g, " ");
		const group: UsageGroup = { name: words.charAt(0).toUpperCase() + words.slice(1), windows: sortWindows(ws) };
		if (usesGroup(id, suffix)) group.current = true;
		groups.push(group);
	}
	// Per-model weekly windows the server labels itself (e.g. "Fable").
	for (const s of o?.rate_limits?.model_scoped ?? []) {
		const name = s?.display_name?.trim();
		if (!name || typeof s.utilization !== "number") continue;
		if (groups.some((g) => g.name.toLowerCase() === name.toLowerCase())) continue;
		const group: UsageGroup = { name, windows: [{ window: "weekly", usedFraction: clamp01(s.utilization / 100), resetsAt: resetMs(s.resets_at) }] };
		if (usesGroup(id, name)) group.current = true;
		groups.push(group);
	}
	return { windows: sorted, groups };
}

/** Models that count against another model's per-model limit: Mythos uses Fable's weekly cap. */
const SHARED_LIMITS = new Map([["fable", ["mythos"]]]);

/** Whether model id `id` (lowercase) counts against the per-model limit group `name` (never empty). */
const usesGroup = (id: string, name: string) => {
	const n = name.toLowerCase();
	return [n, ...(SHARED_LIMITS.get(n) ?? [])].some((m) => id.includes(m));
};

const sortWindows = (w: UsageWindow[]) => w.toSorted((a, b) => WINDOW_MS[a.window] - WINDOW_MS[b.window]);

export type PaceLevel = "ok" | "ahead" | "limit";
/** `projected`: fraction used at reset. `hitInMs`: ms until the limit is hit at the current rate (0 once reached). */
export type Pace = { level: "ok" | "ahead"; projected: number } | { level: "limit"; projected: number; hitInMs: number };

/** Ignore the first few minutes of a window: too little data to project from. */
const MIN_ELAPSED_MS = 10 * 60_000;

/** Usage rate so far, extrapolated to the window's reset. */
export function pace(w: UsageWindow, now = Date.now()): Pace | undefined {
	const span = WINDOW_MS[w.window];
	if (w.resetsAt === undefined) return w.usedFraction > 0 ? undefined : { level: "ok", projected: 0 };
	const left = Math.max(0, w.resetsAt - now);
	const elapsed = span - left;
	if (w.usedFraction >= 1) return { level: "limit", projected: 1, hitInMs: 0 };
	if (elapsed < MIN_ELAPSED_MS || left === 0) return undefined;
	const rate = w.usedFraction / elapsed;
	const projected = rate * span;
	// Used share ahead of elapsed share by enough to end the window near (or past) the limit.
	if (projected <= 1) return { level: projected > 0.9 ? "ahead" : "ok", projected };
	// projected > 1 implies the limit is hit before the reset.
	return { level: "limit", projected, hitInMs: (1 - w.usedFraction) / rate };
}

export const windowLabel = (w: UsageWindowKind) => (w === "5h" ? "5h" : "wk");

export function formatDuration(ms: number): string {
	const m = Math.max(1, Math.round(ms / 60_000));
	if (m < 60) return `${m}m`;
	const h = Math.round(m / 60);
	return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Time until a reset: "34m", "2h 14m", "3d 4h". */
export function resetIn(ms: number): string {
	const m = Math.max(1, Math.round(ms / 60_000));
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h ${m % 60}m`;
	return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Every window the current model counts against: the plan-wide ones (group "") and then its per-model limits
 *  (e.g. Fable's weekly cap), each with the name of its group. */
function limitWindows(u: Usage): { w: UsageWindow; group: string }[] {
	// groups[0] is the group u.windows came from; later current groups are per-model limits.
	const scoped = u.groups?.slice(1).filter((g) => g.current) ?? [];
	return [...u.windows.map((w) => ({ w, group: "" })), ...scoped.flatMap((g) => g.windows.map((w) => ({ w, group: g.name })))];
}

/** Per-model limit groups shown in the pane-header summary text when active (Opus/Sonnet stay in the popover). */
const SUMMARY_GROUPS = new Set(["fable"]);

/** "5h 54% used · wk 22% used", plus Fable's weekly cap when active ("Fable wk 63% used", for Fable and Mythos). */
export function usageText(u: Usage): string {
	if (!u.windows.length) return u.sessionCostUsd !== undefined ? `$${u.sessionCostUsd.toFixed(2)} this session` : "";
	return limitWindows(u)
		.filter(({ group }) => !group || SUMMARY_GROUPS.has(group.toLowerCase()))
		.map(({ w, group }) => [group, windowLabel(w.window), `${Math.round(w.usedFraction * 100)}% used`].filter(Boolean).join(" "))
		.join(" · ");
}

/** The most pressing window's pace as a short label, e.g. "on pace", "ahead: ~130% by reset", "limit in ~40m".
 *  Besides the plan-wide windows, counts the per-model limits (e.g. Fable's weekly cap) of the groups the current
 *  model uses, naming the group in the label ("Fable wk limit in ~3h"). Among limits, the soonest hit wins, so a
 *  limit already reached beats any forecast; `reached` marks that case. */
export function trajectory(u: Usage, now = Date.now()): { level: PaceLevel; text: string; reached?: boolean } | undefined {
	const all = limitWindows(u);
	const rank: Record<PaceLevel, number> = { ok: 0, ahead: 1, limit: 2 };
	const worse = (a: Pace, b: Pace) =>
		rank[a.level] !== rank[b.level] ? rank[a.level] > rank[b.level]
		: a.level === "limit" && b.level === "limit" ? a.hitInMs < b.hitInMs
		: a.projected > b.projected;
	let worst: { w: UsageWindow; group: string; p: Pace } | undefined;
	for (const { w, group } of all) {
		const p = pace(w, now);
		if (p && (!worst || worse(p, worst.p))) worst = { w, group, p };
	}
	if (!worst) return undefined;
	const { w, group, p } = worst;
	const name = [group, all.length > 1 ? windowLabel(w.window) : ""].filter(Boolean).join(" ");
	const pre = name ? `${name} ` : "";
	if (p.level === "limit" && !p.hitInMs) return { level: "limit", text: `${pre}limit reached`, reached: true };
	if (p.level === "limit") return { level: "limit", text: `${pre}limit in ~${formatDuration(p.hitInMs)}` };
	if (p.level === "ahead") return { level: "ahead", text: `${pre}ahead: ~${Math.round(p.projected * 100)}% by reset` };
	return { level: "ok", text: "on pace" };
}

/** A backend error caused by an exhausted usage limit / quota / rate limit, in a form fit for people. */
export interface LimitError {
	/** Backend that reported it, from the "name: " prefix, when present. */
	backend?: string;
	/** The provider's own sentence, without codes, JSON or wrapper prefixes. */
	reason: string;
	/** When it resets: an epoch ms if known exactly, else the provider's wording, ready to show ("in 14m35s", "5pm"). */
	resetAt?: number;
	resetText?: string;
}

/** The sentences providers report an exhausted limit with ("Individual quota reached", "You have hit your limit").
 *  The leading word starts at a word boundary: LIMIT_RE is unanchored, and without it a long run of word characters
 *  (a base64 blob in an error) would be rescanned from every position. */
const LIMIT_SENTENCE = String.raw`(?:(?:\b\w+ )?(?:quota|rate[ _-]?limit|usage limit) (?:reached|exceeded|exhausted)|rate[ _-]?limited|too many requests|insufficient_quota|you(?:'ve| have) (?:hit your (?:usage )?limit|exhausted your (?:capacity|quota)(?: on this model)?))`;

/** A line that opens with a limit sentence ending right there: at a full stop, "!", "·" or the line's end. */
const LIMIT_SENTENCE_LINE = new RegExp(String.raw`^\s*${LIMIT_SENTENCE}\s*(?:[.!·]|$)`, "i");

/** Limit errors in any message: the sentences anywhere, plus looser wordings that are safe in an error message. */
const LIMIT_RE = new RegExp(String.raw`RESOURCE_EXHAUSTED|rate[ _-]?limit|usage limit|hit your (?:usage )?limit|${LIMIT_SENTENCE}`, "i");

/** Whether a line is a limit error sentence ("Individual quota reached. Resets in 20h38m"), rather than prose that
 *  merely talks about a limit ("Quota exceeded errors are swallowed"); for an error an agent writes into its reply. */
export function isLimitSentence(line: string): boolean {
	return LIMIT_SENTENCE_LINE.test(line);
}

/** Whether an error message is about an exhausted usage limit, quota or rate limit. */
export function isLimitError(message: string): boolean {
	return LIMIT_RE.test(message);
}

/** Recognises limit errors in an error message; undefined for any other error. */
export function parseLimitError(message: string): LimitError | undefined {
	if (!LIMIT_RE.test(message)) return undefined;
	const backend = /^([\w.-]+):\s/.exec(message)?.[1];
	const reason = message.split("\n")[0]!.replace(/^(?:[\w.-]+(?: turn)? failed:\s*|[\w.-]+:\s*)+/i, "").trim();
	// Claude Code's "Claude AI usage limit reached|<epoch seconds>".
	const epoch = /\|(\d{9,})$/.exec(reason);
	if (epoch) return { backend, reason: reason.slice(0, epoch.index), resetAt: Number(epoch[1]) * 1000 };
	const reset = /\s*(?:[·,]\s*)?resets? (?:at )?([^.·]+)\.?$/i.exec(reason);
	return reset ? { backend, reason: reason.slice(0, reset.index), resetText: reset[1]!.trim() } : { backend, reason };
}
