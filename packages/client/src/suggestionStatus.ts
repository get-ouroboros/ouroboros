// What the user did with each suggested-session card, per session, in localStorage: a dismissed card stays hidden, and
// one a session was started from stays marked, when the transcript is replayed (reload, switching sessions). Sessions
// that are gone are dropped with each session list.

import { storage, storageKey } from "./store.ts";

/** dismissed: the card was closed (hidden from then on). accepted: a session was started from it. */
export type SuggestionStatus = "dismissed" | "accepted";
/** Where a suggestion appeared (a pane's role, or a side chat's, and its turn or index there) and its prompt. */
export interface SuggestionRef {
	role: string;
	turn: number;
	prompt: string;
}

/** The key prefix of each status's list, resolved per call so it follows the app name. */
const prefix = (status: SuggestionStatus) => storageKey(`suggestion-${status}:`);
const STATUSES: SuggestionStatus[] = ["dismissed", "accepted"];
/** Most keys kept per session and status; the oldest go first. */
const MAX_PER_SESSION = 200;

/** A short stable id for a suggestion: where it appeared and a hash of its prompt. */
function keyOf({ role, turn, prompt }: SuggestionRef): string {
	let h = 5381;
	for (let i = 0; i < prompt.length; i++) h = ((h << 5) + h + prompt.charCodeAt(i)) | 0;
	return `${role}:${turn}:${(h >>> 0).toString(36)}`;
}

function read(status: SuggestionStatus, session: string): string[] {
	try {
		const v = JSON.parse(storage().getItem(prefix(status) + session) ?? "[]");
		return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function write(status: SuggestionStatus, session: string, keys: string[]): void {
	try {
		if (keys.length) storage().setItem(prefix(status) + session, JSON.stringify(keys.slice(-MAX_PER_SESSION)));
		else storage().removeItem(prefix(status) + session);
	} catch {
		// Storage full or unavailable: remembered only until the transcript is replayed.
	}
}

/** What the user did with the suggestion, if anything (dismissal wins). */
export function suggestionStatus(session: string | undefined, ref: SuggestionRef): SuggestionStatus | undefined {
	if (!session) return undefined;
	const key = keyOf(ref);
	return STATUSES.find((st) => read(st, session).includes(key));
}

/** Record what the user did with the suggestion; a suggestion holds one status at a time. */
export function markSuggestion(session: string | undefined, ref: SuggestionRef, status: SuggestionStatus): void {
	if (!session) return;
	const key = keyOf(ref);
	for (const st of STATUSES) {
		const before = read(st, session);
		const keys = before.filter((k) => k !== key);
		if (st === status) keys.push(key);
		else if (keys.length === before.length) continue;
		write(st, session, keys);
	}
}

/** Called with each session list: drops the statuses of sessions that are gone. */
export function pruneSuggestions(ids: string[]): void {
	const live = new Set(ids);
	const prefixes = STATUSES.map(prefix);
	for (let i = storage().length - 1; i >= 0; i--) {
		const k = storage().key(i);
		const p = k && prefixes.find((x) => k.startsWith(x));
		if (k && p && !live.has(k.slice(p.length))) storage().removeItem(k);
	}
}
