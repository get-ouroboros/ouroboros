// Global settings (the same for every launch), saved in ~/.ouroboros/settings.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GlobalSettings, Settings } from "@get-ouroboros/ouroboros-protocol/types";
import { DEFAULT_UPLOAD_MB, MAX_UPLOAD_MB } from "@get-ouroboros/ouroboros-protocol/types";
import { appHome, envPrefix } from "./persist.ts";

export type { GlobalSettings, Settings };

export const DEFAULT_SETTINGS: Settings = { preventSleep: true, allowDisplaySleep: false, allowClosedDisplaySleep: true, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: DEFAULT_UPLOAD_MB, agyFallbacks: [] };

const GLOBAL_KEYS = ["preventSleep", "allowDisplaySleep", "allowClosedDisplaySleep", "checkUpdates", "ntfyUrl", "ntfyToken", "cleanupPeriodDays", "maxUploadMB", "agyFallbacks"] as const satisfies readonly (keyof GlobalSettings)[];

/** Global settings file: $<APP>_SETTINGS_FILE, else <appHome>/settings.json (default app: OUROBOROS_SETTINGS_FILE,
 *  ~/.ouroboros/settings.json). */
export const settingsPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_SETTINGS_FILE`] || join(appHome(appName), "settings.json");

/** The ntfy topic URL, trimmed: "" (off) or an http(s) URL without credentials whose last path segment is a topic
 *  (letters, digits, `_` and `-`, up to 64). Throws a readable Error otherwise. */
export function parseNtfyUrl(v: unknown): string {
	if (typeof v !== "string") throw new Error("The ntfy topic URL must be text.");
	const s = v.trim();
	if (!s) return "";
	if (s.length > 2048) throw new Error("The ntfy topic URL is too long.");
	let u: URL;
	try {
		u = new URL(s);
	} catch {
		throw new Error("The ntfy topic URL must look like https://ntfy.sh/your-topic.");
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("The ntfy topic URL must start with http:// or https://.");
	if (u.username || u.password) throw new Error("Put the ntfy access token in its own field, not in the URL.");
	const topic = u.pathname.split("/").pop() ?? "";
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) throw new Error("The ntfy topic URL must end in a topic name (letters, digits, - and _, up to 64), like https://ntfy.sh/your-topic.");
	return s;
}

/** The ntfy access token, trimmed: "" or up to 512 printable ASCII characters without spaces. Throws otherwise. */
export function parseNtfyToken(v: unknown): string {
	if (typeof v !== "string") throw new Error("The ntfy token must be text.");
	const s = v.trim();
	if (s.length > 512 || !/^[\x21-\x7e]*$/.test(s)) throw new Error("The ntfy token must be at most 512 visible characters without spaces.");
	return s;
}

/** How many days to keep saved sessions: a whole number from 1 to 36500. Throws a readable Error otherwise. */
export function parseCleanupDays(v: unknown): number {
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 36500) throw new Error("Keep sessions for a whole number of days, from 1 to 36500.");
	return v;
}

/** The largest attachment, in MB: a whole number from 1 to MAX_UPLOAD_MB. Throws a readable Error otherwise. */
export function parseUploadMB(v: unknown): number {
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_UPLOAD_MB) throw new Error(`The max upload size must be a whole number of MB, from 1 to ${MAX_UPLOAD_MB}.`);
	return v;
}

const AGY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OPENCODE_ID = /^opencode:[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._:/@-]*)?$/;

/** The agy fallback chain: a list of agy model ids and `opencode:<provider>[/<model>]` entries, trimmed. Throws a
 *  readable Error for a value that is not such a list or has an invalid entry. */
export function parseAgyFallbacks(v: unknown, strict = true): string[] {
	if (!Array.isArray(v)) throw new Error("The agy fallbacks must be a list of model ids.");
	return v.flatMap((e) => {
		const s = agyFallback(e);
		if (s) return s;
		if (strict) throw new Error(`"${String(e)}" is not an agy model id or an opencode:<provider>/<model> entry.`);
		return []; // a saved list keeps its valid entries rather than losing the whole list
	});
}

/** A fallback entry, trimmed, or undefined when it is not a valid one. */
function agyFallback(e: unknown): string | undefined {
	const s = typeof e === "string" ? e.trim() : "";
	return AGY_ID.test(s) || OPENCODE_ID.test(s) ? s : undefined;
}

/** Validators for the non-boolean settings. */
const PARSERS: Record<string, (v: unknown, strict: boolean) => string | number | string[]> = { ntfyUrl: parseNtfyUrl, ntfyToken: parseNtfyToken, cleanupPeriodDays: parseCleanupDays, maxUploadMB: parseUploadMB, agyFallbacks: parseAgyFallbacks };

/** The settings in `v`: booleans as they are, the ntfy strings and the days number when valid; anything else is
 *  dropped. With `strict`, an invalid one throws instead (a patch from the page). */
function pick(v: unknown, strict = false): Partial<Settings> {
	const out: Record<string, boolean | string | number | string[]> = {};
	if (!v || typeof v !== "object" || Array.isArray(v)) return out;
	const o = v as Record<string, unknown>;
	for (const k of GLOBAL_KEYS) {
		const parse = PARSERS[k];
		if (parse) {
			if (!(k in o) || (o[k] === undefined && strict)) continue;
			try {
				out[k] = parse(o[k], strict);
			} catch (e) {
				if (strict) throw e;
			}
		} else if (typeof o[k] === "boolean") out[k] = o[k] as boolean;
	}
	return out as Partial<Settings>;
}

/** Known keys from `v` (booleans, valid ntfy strings and the days number); anything else is dropped. */
export const parseSettings = (v: unknown): Partial<Settings> => pick(v);

export class SettingsStore {
	private value: Settings;
	private listeners = new Set<(s: Settings) => void>();

	constructor(readonly path = settingsPath()) {
		let saved: unknown;
		try {
			saved = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			saved = undefined; // missing or unreadable: defaults
		}
		// Only global keys come from the file; older keys (models, loop, loopEnabled) are ignored.
		this.value = { ...DEFAULT_SETTINGS, ...pick(saved) };
	}

	get(): Settings {
		return { ...this.value };
	}

	/** Applies the known keys of `patch`, saves them if the patch had any, and notifies subscribers.
	 *  Throws, changing nothing, when the patch has an invalid ntfy URL, token or days value. */
	update(patch: unknown): Settings {
		const p = pick(patch, true);
		this.value = { ...this.value, ...p };
		if (Object.keys(p).length) {
			mkdirSync(dirname(this.path), { recursive: true });
			const tmp = `${this.path}.${process.pid}.tmp`;
			// Owner-only: the ntfy topic and token are secrets.
			writeFileSync(tmp, `${JSON.stringify(this.value, null, "\t")}\n`, { mode: 0o600 });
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
