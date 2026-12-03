// Global settings that apply across sessions, in ~/.ouroboros/settings.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_ROLES, EFFORTS, FINISHES, type GlobalSettings, type LoopPrefs, type ModelPick, type ModelPrefs } from "@zolbooo/ouroboros-protocol/types";
import { appHome, envPrefix } from "./persist.ts";

export type { GlobalSettings } from "@zolbooo/ouroboros-protocol/types";

export const DEFAULT_SETTINGS: GlobalSettings = { preventSleep: true, allowClosedDisplaySleep: true };

/** Global settings file: $<APP>_SETTINGS_FILE, else <appHome>/settings.json (default app: OUROBOROS_SETTINGS_FILE,
 *  ~/.ouroboros/settings.json). */
export const settingsPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_SETTINGS_FILE`] || join(appHome(appName), "settings.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Valid per-role model picks from `v` (known roles, string specs, known efforts); anything else is dropped. */
function parseModels(v: unknown): ModelPrefs | undefined {
	if (!isObject(v)) return undefined;
	const out: ModelPrefs = {};
	for (const role of AGENT_ROLES) {
		const p = v[role];
		if (!isObject(p)) continue;
		const pick: ModelPick = {};
		if (typeof p.spec === "string" && p.spec) pick.spec = p.spec;
		if (typeof p.effort === "string" && (EFFORTS as readonly string[]).includes(p.effort)) pick.effort = p.effort as ModelPick["effort"];
		if (Object.keys(pick).length) out[role] = pick;
	}
	return out;
}

/** Valid loop prefs from `v` (boolean enabled, whole rounds 0..20, a known finish); anything else is dropped. */
function parseLoop(v: unknown): LoopPrefs | undefined {
	if (!isObject(v)) return undefined;
	const out: LoopPrefs = {};
	if (typeof v.enabled === "boolean") out.enabled = v.enabled;
	if (typeof v.rounds === "number" && Number.isInteger(v.rounds) && v.rounds >= 0 && v.rounds <= 20) out.rounds = v.rounds;
	if (typeof v.finish === "string" && (FINISHES as readonly string[]).includes(v.finish)) out.finish = v.finish as LoopPrefs["finish"];
	return out;
}

/** Known keys from `v` (booleans, per-role model picks and loop prefs); anything else is dropped. */
export function parseSettings(v: unknown): Partial<GlobalSettings> {
	const o = isObject(v) ? v : {};
	const out: Partial<GlobalSettings> = {};
	for (const k of ["preventSleep", "allowClosedDisplaySleep"] as const) if (typeof o[k] === "boolean") out[k] = o[k];
	const models = parseModels(o.models);
	if (models) out.models = models;
	const loop = parseLoop(o.loop);
	if (loop) out.loop = loop;
	return out;
}

export class SettingsStore {
	private value: GlobalSettings;
	private listeners = new Set<(s: GlobalSettings) => void>();

	constructor(readonly path = settingsPath()) {
		let saved: unknown;
		try {
			saved = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			saved = undefined; // missing or unreadable: defaults
		}
		this.value = { ...DEFAULT_SETTINGS, ...parseSettings(saved) };
	}

	get(): GlobalSettings {
		return { ...this.value };
	}

	/** Applies the known keys of `patch`, saves, and notifies subscribers. Model picks merge per role and field, so
	 *  a patch for one role keeps the others; loop prefs merge per field. */
	update(patch: unknown): GlobalSettings {
		const p = parseSettings(patch);
		const models = { ...this.value.models };
		for (const [role, pick] of Object.entries(p.models ?? {}) as [keyof ModelPrefs, ModelPick][]) models[role] = { ...models[role], ...pick };
		this.value = { ...this.value, ...p, ...(p.models && { models }), ...(p.loop && { loop: { ...this.value.loop, ...p.loop } }) };
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(this.value, null, "\t")}\n`);
		renameSync(tmp, this.path);
		for (const l of this.listeners) l(this.get());
		return this.get();
	}

	subscribe(fn: (s: GlobalSettings) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}
