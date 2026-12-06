// Composer drafts scoped by session: each session keeps its own unsent text per role, persisted in
// localStorage so it survives switching sessions and reloading. Sending clears only that session's draft.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { sessionId } from "./connection.ts";
import { panes } from "./panes.ts";
import { storageKey } from "./store.ts";

const PREFIX = storageKey("draft:");
/** Drafts typed before the page knows which session it shows (no `?session=` and no session list yet). */
const NEW_KEY = "new";

type Draft = Partial<Record<Role, string>>;

/** The session whose draft the composers hold right now. */
let shown = sessionId ?? NEW_KEY;

function read(key: string): Draft {
	try {
		const v = JSON.parse(localStorage.getItem(PREFIX + key) ?? "{}");
		return v && typeof v === "object" ? v : {};
	} catch {
		return {};
	}
}

function write(key: string, draft: Draft) {
	const kept = Object.fromEntries(Object.entries(draft).filter(([, t]) => t?.trim()));
	try {
		if (Object.keys(kept).length) localStorage.setItem(PREFIX + key, JSON.stringify(kept));
		else localStorage.removeItem(PREFIX + key);
	} catch {
		// Storage full or unavailable: drafts just stay in memory for this page.
	}
}

/** Store what the composers hold as the shown session's draft. */
function save() {
	write(shown, { ...read(shown), ...Object.fromEntries(Object.entries(panes).map(([r, p]) => [r, p.input.value])) });
}

/** Show the current session's draft in the composers (after a switch, or on load). */
export function restoreDrafts() {
	if (!sessionId || sessionId === shown) return;
	save();
	shown = sessionId;
	const draft = read(shown);
	for (const [r, p] of Object.entries(panes)) p.input.value = draft[r] ?? "";
}

const bound = new WeakSet<object>();

/** Keep drafts saved as they change; call whenever new panes were made (panes already bound are skipped). */
export function bindDrafts() {
	const draft = read(shown);
	for (const [r, p] of Object.entries(panes)) {
		if (bound.has(p)) continue;
		bound.add(p);
		p.input.value = draft[r] ?? "";
		p.input.addEventListener("input", save);
		// The submit handler clears the input synchronously before its first await; save after it.
		p.form.addEventListener("submit", () => queueMicrotask(save));
	}
}

/** Called with each session list: learns the default session and drops drafts of sessions that are gone. */
export function syncDrafts(ids: string[]) {
	if (shown === NEW_KEY && ids[0]) {
		// A draft typed before we knew the session belongs to it; fill empty composers from its saved draft.
		write(NEW_KEY, {});
		shown = ids[0];
		const stored = read(shown);
		for (const [r, p] of Object.entries(panes)) p.input.value ||= stored[r] ?? "";
		save();
	}
	const live = new Set(ids);
	for (let i = localStorage.length - 1; i >= 0; i--) {
		const k = localStorage.key(i);
		if (!k?.startsWith(PREFIX)) continue;
		const id = k.slice(PREFIX.length);
		if (id !== NEW_KEY && !live.has(id)) localStorage.removeItem(k);
	}
}
