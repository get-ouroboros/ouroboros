// WebSocket to the server, authenticated with the token from the page URL (or by the server alone); reconnects with backoff.

import type { ClientMessage } from "@get-ouroboros/ouroboros-protocol";
import { serverAuthenticates, wsUrl } from "./auth.ts";
import { $ } from "./dom.ts";
import type { ServerMessage } from "./store.ts";

export const token = new URLSearchParams(location.search).get("token");
/** The server identifies users itself (see auth.ts): the page needs no token. */
const serverAuth = serverAuthenticates(document);
/** The page may connect: it has a token, or the server needs none. */
export const canConnect = !!token || serverAuth;
/** The session this page shows (`?session=`); the server picks the first one when absent. */
export let sessionId = new URLSearchParams(location.search).get("session") ?? undefined;
let ws: WebSocket | undefined;
let handlers: ConnectionHandlers | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retries = 0;

export const isOnline = () => ws?.readyState === WebSocket.OPEN;

let flashTimer: ReturnType<typeof setTimeout> | undefined;
export function flash(text: string) {
	$("flash").textContent = text;
	clearTimeout(flashTimer);
	flashTimer = setTimeout(() => ($("flash").textContent = ""), 6000);
}

/** Send a message to the server; false (after flashing a notice) when not connected. */
export function send(msg: ClientMessage): boolean {
	if (!isOnline()) {
		flash("Not connected.");
		return false;
	}
	ws!.send(JSON.stringify(msg));
	return true;
}

export interface ConnectionHandlers {
	message: (m: ServerMessage) => void;
	open: () => void;
	close: () => void;
	/** The page is about to show another session (called before reconnecting). */
	switched?: () => void;
}

export function connect(h: ConnectionHandlers) {
	handlers = h;
	const scheme = location.protocol === "https:" ? "wss" : "ws";
	ws = new WebSocket(wsUrl(scheme, location.host, token, sessionId));
	ws.onopen = () => {
		retries = 0;
		$("conn").textContent = "";
		h.open();
	};
	ws.onmessage = (m) => h.message(JSON.parse(m.data));
	ws.onclose = () => {
		$("conn").textContent = "Reconnecting…";
		h.close();
		retryTimer = setTimeout(() => connect(h), Math.min(5000, 500 * 2 ** retries++));
	};
}

// Back/Forward across a session switch: show the session the URL names, so the page and the address bar agree.
// An entry without ?session= (the URL the CLI prints) goes back to the server's default session. The URL is already
// right, so this doesn't rewrite it.
addEventListener("popstate", () => {
	const id = new URLSearchParams(location.search).get("session") ?? undefined;
	if (id === sessionId) return;
	sessionId = id;
	handlers?.switched?.();
	reconnect();
});

/** Shows another session: records it in the URL and reconnects, so its replay and state load. */
export function switchSession(id: string) {
	if (id === sessionId && isOnline()) return;
	const changed = id !== sessionId;
	sessionId = id;
	if (changed) handlers?.switched?.();
	const url = new URL(location.href);
	url.searchParams.set("session", id);
	// Keep the entry's state (the settings page tags the entry it pushed).
	history.replaceState(history.state, "", url);
	reconnect();
}

/** Drops the socket (without its reconnect-on-close) and connects again for `sessionId`. */
function reconnect() {
	const old = ws;
	if (old) {
		old.onclose = null;
		old.onmessage = null;
		old.close();
	}
	clearTimeout(retryTimer);
	if (handlers) {
		retries = 0;
		connect(handlers);
	}
}
