// The draft a new session should open with (a suggestion's "Create"), and what to run once it exists (marking the
// suggestion started): they wait here from the newSession request until the server replies sessionCreated, and are
// dropped if the request is rejected, the socket closes, or the page starts another session first.

/** The request in flight: its id (echoed on rejection), the text for the new session's composer, and its callback. */
let pending: { rid: string; text?: string; onCreated?: () => void } | undefined;
let requests = 0;

/** For a newSession request about to be sent: the id to send it with when it carries a draft or an `onCreated`
 *  (forgetting any earlier one). */
export function armDraft(text: string | undefined, onCreated?: () => void): string | undefined {
	pending = undefined;
	if (text === undefined && !onCreated) return undefined;
	const rid = `new-session-draft-${++requests}`;
	pending = { rid, text, onCreated };
	return rid;
}

/** For sessionCreated: runs the request's `onCreated`, and returns the draft for the session just made, if this page
 *  asked for one (once). */
export function takeCreatedDraft(): string | undefined {
	const p = pending;
	pending = undefined;
	p?.onCreated?.();
	return p?.text;
}

/** Forget the pending draft: its request never went out, the socket closed, the page switched sessions, or the page
 *  is starting another session (a fork, a folder's session) whose sessionCreated must not take it. */
export function dropPendingDraft() {
	pending = undefined;
}

/** For a rejection: forget the pending draft only if it was its request that was rejected (`id` echoed). */
export function dropRejectedDraft(id: string | undefined) {
	if (id !== undefined && pending?.rid === id) pending = undefined;
}
