// The user's last model/effort pick per agent role, kept in the server's global settings (settings.json) and applied
// to sessions this page starts, so a new session opens with the models the user last chose instead of the defaults.

import { type AgentRole, type BackendKind, type Effort, type GlobalSettings, type ModelInfo, type ModelPick, type ModelPrefs, type SessionState } from "@zolbooo/ouroboros-protocol";
import { send } from "./connection.ts";
import { storageKey, store } from "./store.ts";

type Choice = { type: "setModel"; role: AgentRole; spec: string } | { type: "setEffort"; role: AgentRole; effort: Effort };

/** Where older versions kept the picks in this browser; moved into the settings once, then removed. */
const LEGACY_KEY = "ouroboros.modelPrefs";

/** Sends picks saved in localStorage by older versions to the server settings (roles not set there yet), then
 *  forgets them. Call once the settings are known. */
export function migrateLegacyPrefs(settings: GlobalSettings) {
	let legacy: unknown;
	try {
		legacy = JSON.parse(localStorage.getItem(storageKey(LEGACY_KEY)) ?? "null");
		localStorage.removeItem(storageKey(LEGACY_KEY));
	} catch {
		return;
	}
	if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return;
	const known = settings.models ?? {};
	const patch = Object.fromEntries(Object.entries(legacy).filter(([role]) => !known[role as AgentRole]));
	if (Object.keys(patch).length) send({ type: "setSettings", settings: { models: patch as ModelPrefs } });
}

/** Sends a model/effort choice and remembers it as the default for new sessions. */
export function sendChoice(m: Choice) {
	send(m);
	// The server merges per role and field, so send just this pick.
	send({ type: "setSettings", settings: { models: { [m.role]: m.type === "setModel" ? { spec: m.spec } : { effort: m.effort } } } });
}

/** Whether a stored spec names a model the server currently lists. */
function listed(spec: string, models: Partial<Record<BackendKind, ModelInfo[]>>): boolean {
	const i = spec.indexOf(":");
	if (i < 0) return false;
	const list = models[spec.slice(0, i) as BackendKind];
	return !!list?.some((m) => m.id === spec.slice(i + 1));
}

/** The messages that move a session's roles to the stored picks. Stored values that are no longer offered (an
 *  unlisted model, a role the session lacks) are skipped, leaving the server default. */
export function prefCommands(prefs: ModelPrefs, state: SessionState, models: Partial<Record<BackendKind, ModelInfo[]>>): Choice[] {
	const out: Choice[] = [];
	for (const [role, pick] of Object.entries(prefs) as [AgentRole, ModelPick][]) {
		const r = role === "planner" ? state.planner : state.roles[role];
		if (!r) continue;
		let spec = r.spec;
		if (pick.spec && listed(pick.spec, models)) {
			if (pick.spec !== r.spec) out.push({ type: "setModel", role, spec: pick.spec });
			spec = pick.spec;
		}
		// Only Claude takes a separate effort; agy's is part of the model id.
		const effort = pick.effort;
		if (spec.startsWith("claude:") && effort && (spec !== r.spec || effort !== r.effort)) out.push({ type: "setEffort", role, effort });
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

/** Applies the stored picks (and loop prefs) to the current session once its state, the model list and the settings are known. */
export function applyModelPrefs() {
	const { state, models, settings } = store;
	if (!pending || !state || !settings || !Object.keys(models).length) return;
	pending = false;
	for (const m of prefCommands(settings.models ?? {}, state, models)) send(m);
	// Sessions without the loop feature have no rounds and reject setRounds/setFinish.
	if (state.rounds == null) return;
	const { rounds, finish } = settings.loop ?? {};
	if (rounds != null && rounds !== state.rounds) send({ type: "setRounds", rounds });
	if (finish && finish !== state.finish) send({ type: "setFinish", finish });
}
