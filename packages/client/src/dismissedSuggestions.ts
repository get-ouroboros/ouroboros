// Suggested-session cards the user dismissed, per session, in localStorage so a dismissed card stays hidden when the
// transcript is replayed (reload, switching sessions). Sessions that are gone are dropped with each session list.

import { storage, storageKey } from "./store.ts";

/** The key prefix, resolved per call so it follows the app name. */
const prefix = () => storageKey("suggestion-dismissed:");
/** Most dismissals kept per session; the oldest go first. */
const MAX_PER_SESSION = 200;

/** A short stable id for a suggestion: where it appeared (role, turn) and a hash of its prompt. */
export function suggestionKey(role: string, turn: number, prompt: string): string {
	let h = 5381;
	for (let i = 0; i < prompt.length; i++) h = ((h << 5) + h + prompt.charCodeAt(i)) | 0;
	return `${role}:${turn}:${(h >>> 0).toString(36)}`;
}

function read(session: string): string[] {
	try {
		const v = JSON.parse(storage().getItem(prefix() + session) ?? "[]");
		return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
	} catch {
		return [];
	}
}

export function isSuggestionDismissed(session: string | undefined, key: string): boolean {
	return !!session && read(session).includes(key);
}

export function dismissSuggestion(session: string | undefined, key: string): void {
	if (!session) return;
	const keys = read(session).filter((k) => k !== key);
	keys.push(key);
	try {
		storage().setItem(prefix() + session, JSON.stringify(keys.slice(-MAX_PER_SESSION)));
	} catch {
		// Storage full or unavailable: the card stays hidden only until the transcript is replayed.
	}
}

/** Called with each session list: drops dismissals of sessions that are gone. */
export function pruneDismissedSuggestions(ids: string[]): void {
	const live = new Set(ids);
	for (let i = storage().length - 1; i >= 0; i--) {
		const k = storage().key(i);
		if (k?.startsWith(prefix()) && !live.has(k.slice(prefix().length))) storage().removeItem(k);
	}
}
