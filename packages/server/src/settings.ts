// Global settings that apply across sessions, in ~/.ouroboros/settings.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { GlobalSettings } from "@zolbooo/ouroboros-protocol/types";
import { envPrefix } from "./persist.ts";

export type { GlobalSettings } from "@zolbooo/ouroboros-protocol/types";

export const DEFAULT_SETTINGS: GlobalSettings = { preventSleep: true, allowClosedDisplaySleep: true };

/** Global settings file: $<APP>_SETTINGS_FILE, else ~/.<appName>/settings.json (default app: OUROBOROS_SETTINGS_FILE,
 *  ~/.ouroboros/settings.json). */
export const settingsPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_SETTINGS_FILE`] ?? join(homedir(), `.${appName}`, "settings.json");

/** Known boolean keys from `v`; anything else is dropped. */
export function parseSettings(v: unknown): Partial<GlobalSettings> {
	const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
	const out: Partial<GlobalSettings> = {};
	for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof GlobalSettings)[]) if (typeof o[k] === "boolean") out[k] = o[k];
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

	/** Applies the known keys of `patch`, saves, and notifies subscribers. */
	update(patch: unknown): GlobalSettings {
		this.value = { ...this.value, ...parseSettings(patch) };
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
