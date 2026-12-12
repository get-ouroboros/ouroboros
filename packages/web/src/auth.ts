// How the page authenticates: with the token in its URL, or, when the server identifies users itself
// (`authenticate`), with no token at all. Such a server marks the page it serves with this meta tag.

const AUTH_META = "ouroboros-auth";

/** Whether the document carries the server's marker (a `<meta name="ouroboros-auth" content="server">`). */
export const serverAuthenticates = (doc: Pick<Document, "querySelector">): boolean => doc.querySelector(`meta[name="${AUTH_META}"]`)?.getAttribute("content") === "server";

/** The /ws URL: `token` only when there is one; `session` when the page shows a specific one. */
export function wsUrl(scheme: string, host: string, token: string | null, session?: string): string {
	const q = new URLSearchParams();
	if (token) q.set("token", token);
	if (session) q.set("session", session);
	const s = q.toString();
	return `${scheme}://${host}/ws${s ? `?${s}` : ""}`;
}
