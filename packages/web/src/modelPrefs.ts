// The user's last model/effort pick per agent role, kept in localStorage and applied to sessions this page starts,
// so a new session opens with the models the user last chose instead of the server defaults.

import { type AgentRole, type BackendKind, EFFORTS, type Effort, type ModelInfo, type SessionState } from "@zolbooo/ouroboros-protocol";
import { send } from "./connection.ts";
import { storageKey, store } from "./store.ts";

type ModelPick = { spec?: string; effort?: Effort };
type ModelPrefs = Partial<Record<AgentRole, ModelPick>>;
type Choice = { type: "setModel"; role: AgentRole; spec: string } | { type: "setEffort"; role: AgentRole; effort: Effort };

const KEY = "ouroboros.modelPrefs";

function loadModelPrefs(): ModelPrefs {
	try {
		const v = JSON.parse(localStorage.getItem(storageKey(KEY)) ?? "{}");
		return v && typeof v === "object" && !Array.isArray(v) ? v : {};
	} catch {
		return {};
	}
}

/** Records a pick (a setModel/setEffort the user made) on top of the stored prefs. */
export function withChoice(prefs: ModelPrefs, m: Choice): ModelPrefs {
	const prev = prefs[m.role] ?? {};
	return { ...prefs, [m.role]: m.type === "setModel" ? { ...prev, spec: m.spec } : { ...prev, effort: m.effort } };
}

/** Sends a model/effort choice and remembers it as the default for new sessions. */
export function sendChoice(m: Choice) {
	try {
		localStorage.setItem(storageKey(KEY), JSON.stringify(withChoice(loadModelPrefs(), m)));
	} catch {
		// Storage full or blocked: the choice still applies to this session.
	}
	send(m);
}

/** Whether a stored spec names a model the server currently lists. */
function listed(spec: string, models: Partial<Record<BackendKind, ModelInfo[]>>): boolean {
	const i = spec.indexOf(":");
	if (i < 0) return false;
	const list = models[spec.slice(0, i) as BackendKind];
	return !!list?.some((m) => m.id === spec.slice(i + 1));
}

/** The messages that move a session's roles to the stored picks. Stored values that are no longer offered (an
 *  unlisted model, an unknown effort, a role the session lacks) are skipped, leaving the server default. */
export function prefCommands(prefs: ModelPrefs, state: SessionState, models: Partial<Record<BackendKind, ModelInfo[]>>): Choice[] {
	const out: Choice[] = [];
	for (const [role, pick] of Object.entries(prefs) as [AgentRole, ModelPick][]) {
		const r = role === "planner" ? state.planner : state.roles[role];
		if (!r || !pick || typeof pick !== "object") continue;
		let spec = r.spec;
		if (typeof pick.spec === "string" && listed(pick.spec, models)) {
			if (pick.spec !== r.spec) out.push({ type: "setModel", role, spec: pick.spec });
			spec = pick.spec;
		}
		// Only Claude takes a separate effort; agy's is part of the model id.
		const effort = pick.effort;
		if (spec.startsWith("claude:") && effort && EFFORTS.includes(effort) && (spec !== r.spec || effort !== r.effort)) out.push({ type: "setEffort", role, effort });
	}
	return out;
}

/** Set by sessions this page creates (and a fresh session on load); cleared once the prefs are applied. */
let pending = false;

/** Marks the next session state as one to apply the stored picks to. */
export function expectNewSession() {
	pending = true;
}

/** Whether a session state looks unused (no title or task yet, nothing running). */
export const isFresh = (s: SessionState) => !s.title && !s.lastTask && !s.busy;

/** Applies the stored picks to the current session once both its state and the model list are known. */
export function applyModelPrefs() {
	const { state, models } = store;
	if (!pending || !state || !Object.keys(models).length) return;
	pending = false;
	for (const m of prefCommands(loadModelPrefs(), state, models)) send(m);
}
