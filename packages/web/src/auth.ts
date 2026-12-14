// How the page authenticates: with the token in its URL, or, when the server identifies users itself
// (`authenticate`), with no token at all. Such a server marks the page it serves with this meta tag.

/** Whether the document carries the server's marker (a `<meta name="ouroboros-auth" content="server">`). */
export const serverAuthenticates = (doc: Pick<Document, "querySelector">): boolean => doc.querySelector('meta[name="ouroboros-auth"]')?.getAttribute("content") === "server";
