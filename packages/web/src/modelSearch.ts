// Model entries for the autocomplete pickers: grouping (Claude / Antigravity / OpenCode), merging of effort siblings, filtering.

import { type Effort, EFFORTS, parseAgyEffort, reachesGoogleOnly } from "@get-ouroboros/ouroboros-protocol";

export type ModelGroup = "claude" | "agy" | "opencode";

export const GROUP_LABEL: Record<ModelGroup, string> = { claude: "Claude", agy: "Antigravity", opencode: "OpenCode" };
const GROUP_ORDER: ModelGroup[] = ["claude", "agy", "opencode"];

export interface ModelEntry {
	/** The spec picking this entry selects; for merged effort siblings, the first sibling (or the current model). */
	spec: string;
	/** Identity: the effort-less base for agy siblings, else the spec. */
	key: string;
	/** Display name, without the effort for merged siblings. */
	name: string;
	group: ModelGroup;
}

/** The effort-less base of an agy spec ("agy:gemini-4-neon"), or undefined. */
export function agyBaseOf(spec: string): string | undefined {
	if (!spec.startsWith("agy:")) return undefined;
	const parsed = parseAgyEffort(spec.slice(4));
	return parsed && `agy:${parsed.base}`;
}

/** A name without its trailing effort: "Gemini 4 Neon (High)" -> "Gemini 4 Neon". */
export function stripEffort(name: string): string {
	return name.replace(new RegExp(`[\\s(\\-]*\\b(${EFFORTS.join("|")})\\b\\)?\\s*$`, "i"), "");
}

/** The group of a model: by kind, with OpenCode ids (or a bare `opencode:` spec's kind) under OpenCode. */
export function groupOf(kind: string, id: string): ModelGroup {
	return kind === "claude" ? "claude" : kind === "opencode" || id.startsWith("opencode:") ? "opencode" : "agy";
}

/** Whether a read-only agent can run the model: its sandbox reaches only Google's APIs, so of OpenCode's models only the
 *  Google ones (the Google AI plan, a Gemini API key, Vertex AI) work there. */
export function readOnlyCanRun(spec: string): boolean {
	const id = spec.startsWith("agy:") ? spec.slice(4) : spec;
	return reachesGoogleOnly(id);
}

/**
 * Every listed model as an entry, in group order (Claude, Antigravity, OpenCode), agy/OpenCode effort siblings merged.
 * `current` (a spec) is marked by its entry's spec equalling it; when it isn't listed it is added, named `currentName`.
 */
export function modelEntries(models: Partial<Record<string, { id: string; name?: string }[]>>, current = "", currentName = current): ModelEntry[] {
	const entries: ModelEntry[] = [];
	const seen = new Set<string>();
	const currentBase = agyBaseOf(current);
	for (const [kind, list] of Object.entries(models)) {
		for (const m of list ?? []) {
			const spec = `${kind}:${m.id}`;
			const base = agyBaseOf(spec);
			const key = base ?? spec;
			if (seen.has(key)) continue;
			seen.add(key);
			const name = m.name || m.id;
			entries.push({
				spec: base && base === currentBase ? current : spec,
				key,
				name: base ? stripEffort(name) || base.slice(4) : name,
				group: groupOf(kind, m.id),
			});
		}
	}
	if (current && !seen.has(currentBase ?? current)) {
		entries.push({ spec: current, key: currentBase ?? current, name: currentName, group: groupOf(current.split(":")[0]!, current.slice(current.indexOf(":") + 1)) });
	}
	return entries.toSorted((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
}

/** Entries whose spec or name contains `query` (case-insensitive, trimmed); all when it is empty. */
export function filterEntries(entries: ModelEntry[], query: string): ModelEntry[] {
	const q = query.trim().toLowerCase();
	return q ? entries.filter((e) => e.spec.toLowerCase().includes(q) || e.name.toLowerCase().includes(q) || e.key.toLowerCase().includes(q)) : entries;
}

/** The typed spec to offer as "Use spec ...": the trimmed query, unless empty or exactly a listed spec. */
export function customSpec(entries: ModelEntry[], query: string): string | undefined {
	const q = query.trim();
	return q && !entries.some((e) => e.spec === q || e.key === q) ? q : undefined;
}

/** The effort slider's starting stop and its "(current)" stop (-1 when none) for a picked model: the effort the role
 *  runs at now (`effort`, which a switch to Claude keeps), else high, else the middle; it is current only when the
 *  pick is the role's own model (`same`). */
export function effortSliderStops(efforts: readonly Effort[], effort: Effort | undefined, same: boolean): { start: number; current: number } {
	const kept = effort ? efforts.indexOf(effort) : -1;
	const high = efforts.indexOf("high");
	return { start: kept >= 0 ? kept : high >= 0 ? high : (efforts.length - 1) >> 1, current: same ? kept : -1 };
}

/** A row of the model list: a model (`efforts` set when it takes one: "expanded" while its efforts show) or
 *  one of an expanded model's efforts (`start` is the one a keyboard expand highlights, `current` the role's own). */
export type ModelRow =
	| { kind: "model"; entry: ModelEntry; efforts?: "collapsed" | "expanded" }
	| { kind: "effort"; entry: ModelEntry; effort: Effort; start: boolean; current: boolean };

/** The rows for `entries` (already filtered): each model, followed by its efforts when it is the `expanded` spec.
 *  `efforts(spec)` is undefined for a model that takes none. */
export function buildModelRows(
	entries: readonly ModelEntry[],
	expanded: string | undefined,
	efforts?: (spec: string) => { efforts: readonly Effort[]; start: number; current: number } | undefined,
): ModelRow[] {
	const rows: ModelRow[] = [];
	for (const entry of entries) {
		const info = efforts?.(entry.spec);
		const open = !!info && entry.spec === expanded;
		rows.push({ kind: "model", entry, ...(info && { efforts: open ? "expanded" : "collapsed" }) });
		if (info && open) info.efforts.forEach((effort, i) => rows.push({ kind: "effort", entry, effort, start: i === info.start, current: i === info.current }));
	}
	return rows;
}
