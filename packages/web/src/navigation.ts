// The address bar and the session the page shows: `?session=` names it, and the client's connection follows.
// Navigation is the page's business; the client only reports a switch (onSessionSwitch) and takes one (switchSession).

import { onSessionSwitch, sessionId, switchSession } from "@get-ouroboros/ouroboros-client";

/** The access token in the page URL, if any. */
export const urlToken = (): string | null => new URLSearchParams(location.search).get("token");

/** The session the page URL names (`?session=`); undefined when absent: the server then picks the first one. */
export const urlSession = (): string | undefined => new URLSearchParams(location.search).get("session") ?? undefined;

/**
 * Keeps the address bar and the connection's session in agreement, both ways. A session switch is recorded in the URL
 * (replacing the entry, and keeping its state: the settings page tags the entry it pushed). Back/Forward across a
 * switch shows the session the URL names; an entry without ?session= (the URL the CLI prints) goes back to the
 * server's default session. The URL is already right then, so it is not rewritten. Returns a function that unbinds both.
 */
export function bindNavigation(): () => void {
	const offSwitch = onSessionSwitch((id) => {
		// Already right: a Back/Forward that switched, or a switch to the session on show.
		if (urlSession() === id) return;
		const url = new URL(location.href);
		// No id is the server's default session, which the URL names by leaving ?session= out.
		if (id === undefined) url.searchParams.delete("session");
		else url.searchParams.set("session", id);
		history.replaceState(history.state, "", url);
	});
	const onPopState = () => {
		const id = urlSession();
		if (id !== sessionId) switchSession(id);
	};
	addEventListener("popstate", onPopState);
	return () => {
		offSwitch();
		removeEventListener("popstate", onPopState);
	};
}
