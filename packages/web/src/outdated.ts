// The "server is older than the page" notice: the page is read from disk per request, so a rebuild under a long-running
// server serves a page that may send messages the server doesn't know.

import { $ } from "./dom.ts";

/** Whether a `rejected` message is the server not knowing a message type (an older server than this page). */
export const isUnknownTypeRejection = (message: string) => message.startsWith('Unknown message type "');

/** The notice text; /restart is only offered when this server handles it. */
export const outdatedText = (restartable: boolean) =>
	`This server is older than the page: ${restartable ? "type /restart" : "restart Ouroboros"} to update it.`;

/** Show the persistent notice in the header (it stays until the page reloads). `restartable`: the server handles /restart. */
export function showOutdated(restartable: boolean) {
	const node = $("outdated");
	node.textContent = outdatedText(restartable);
	node.title = node.textContent;
	node.hidden = false;
}
