// The draft a new session should open with (a suggestion's "Create"): its text waits here from the newSession request
// until the server replies sessionCreated, and is dropped if the request is rejected, the socket closes, or the page
// starts another session first.

/** The request in flight: its id (echoed on rejection) and the text for the new session's composer. */
let pending: { rid: string; text: string } | undefined;
let requests = 0;

/** For a newSession request about to be sent: the id to send it with when it carries a draft (forgetting any earlier one). */
export function armDraft(text: string | undefined): string | undefined {
	pending = undefined;
	if (text === undefined) return undefined;
	const rid = `new-session-draft-${++requests}`;
	pending = { rid, text };
	return rid;
}

/** For sessionCreated: the draft for the session just made, if this page asked for one (once). */
export function takeCreatedDraft(): string | undefined {
	const text = pending?.text;
	pending = undefined;
	return text;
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
