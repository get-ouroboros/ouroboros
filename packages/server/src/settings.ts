// Settings: global ones (the same for every launch) saved in ~/.ouroboros/settings.json, and the launch's own
// (Loop on/off) kept in memory and shared by its sessions.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GlobalSettings, LaunchSettings, Settings } from "@get-ouroboros/ouroboros-protocol/types";
import { appHome, envPrefix } from "./persist.ts";

export type { GlobalSettings, LaunchSettings, Settings };

export const DEFAULT_SETTINGS: Settings = { preventSleep: true, allowClosedDisplaySleep: true, checkUpdates: true, loopEnabled: true };

const GLOBAL_KEYS = ["preventSleep", "allowClosedDisplaySleep", "checkUpdates"] as const satisfies readonly (keyof GlobalSettings)[];
const LAUNCH_KEYS = ["loopEnabled"] as const satisfies readonly (keyof LaunchSettings)[];

/** Global settings file: $<APP>_SETTINGS_FILE, else <appHome>/settings.json (default app: OUROBOROS_SETTINGS_FILE,
 *  ~/.ouroboros/settings.json). */
export const settingsPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_SETTINGS_FILE`] || join(appHome(appName), "settings.json");

/** The boolean values of `keys` in `v`; anything else is dropped. */
function pick<K extends string>(v: unknown, keys: readonly K[]): Partial<Record<K, boolean>> {
	const out: Partial<Record<K, boolean>> = {};
	if (!v || typeof v !== "object" || Array.isArray(v)) return out;
	const o = v as Record<string, unknown>;
	for (const k of keys) if (typeof o[k] === "boolean") out[k] = o[k];
	return out;
}

/** Known keys from `v` (booleans); anything else is dropped. */
export const parseSettings = (v: unknown): Partial<Settings> => pick(v, [...GLOBAL_KEYS, ...LAUNCH_KEYS]);

export class SettingsStore {
	private value: Settings;
	private listeners = new Set<(s: Settings) => void>();

	constructor(
		readonly path = settingsPath(),
		launch: Partial<LaunchSettings> = {},
	) {
		let saved: unknown;
		try {
			saved = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			saved = undefined; // missing or unreadable: defaults
		}
		// Only global keys come from the file; older keys (models, loop, loopEnabled) are ignored.
		this.value = { ...DEFAULT_SETTINGS, ...pick(saved, GLOBAL_KEYS), ...pick(launch, LAUNCH_KEYS) };
	}

	get(): Settings {
		return { ...this.value };
	}

	/** Applies the known keys of `patch`, saves the global ones if the patch had any, and notifies subscribers. */
	update(patch: unknown): Settings {
		const p = parseSettings(patch);
		this.value = { ...this.value, ...p };
		if (GLOBAL_KEYS.some((k) => k in p)) {
			mkdirSync(dirname(this.path), { recursive: true });
			const tmp = `${this.path}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify(pick(this.value, GLOBAL_KEYS), null, "\t")}\n`);
			renameSync(tmp, this.path);
		}
		for (const l of this.listeners) l(this.get());
		return this.get();
	}

	subscribe(fn: (s: Settings) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}
