// WebSocket to the server, authenticated with the token from the page URL (or by the server alone); reconnects with backoff.
//
// The connection knows nothing of the page: it reports through events (a notice, a session switch, and to the bus,
// which tells onConnection observers, the socket opening and dropping) that the view layer turns into text, and it is given what the page knows (the token, the server's auth mode, the session
// the address bar names) by configureConnection. Keeping the address bar in step with the session is the page's job:
// it listens to onSessionSwitch and calls switchSession when the user navigates back or forward.

import type { ClientMessage, ServerMessage } from "@get-ouroboros/ouroboros-protocol";

/** What the page tells the connection before connecting. */
export interface ConnectionOptions {
	/** The server's host and port (`location.host`). */
	host: string;
	/** Whether the page is served over https, so the socket is wss. */
	secure: boolean;
	/** The access token from the page URL, if any. */
	token?: string | null;
	/** The server identifies users itself (the page carries `<meta name="ouroboros-auth" content="server">`): the page needs no token. */
	serverAuth?: boolean;
	/** The session the page opens on (`?session=`); the server picks the first one when absent. */
	sessionId?: string;
	/** Opens the socket for a URL; defaults to `new WebSocket(url)`. Tests and non-browser hosts pass their own. */
	createSocket?: (url: string) => WebSocket;
}

/** The access token the page was opened with (null when there is none); set by configureConnection. */
export let token: string | null = null;
/** The page may connect: it has a token, or the server needs none. Set by configureConnection. */
export let canConnect = false;
/** The session this page shows; undefined until the page names one (the server then picks the first). Live binding: it changes on switchSession. */
export let sessionId: string | undefined;

/** Where and how to connect; undefined until configureConnection runs. */
let config: { host: string; secure: boolean; createSocket: (url: string) => WebSocket } | undefined;
let ws: WebSocket | undefined;
let handlers: ConnectionHandlers | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retries = 0;

const socketListeners = new Set<(online: boolean) => void>();
const noticeListeners = new Set<(text: string) => void>();
const switchListeners = new Set<(id: string | undefined) => void>();

/** Calls every listener, so one that throws does not stop the others or the connection. */
function emit<T>(listeners: Set<(v: T) => void>, v: T) {
	for (const fn of Array.from(listeners)) {
		try {
			fn(v);
		} catch (e) {
			console.error(e);
		}
	}
}

/**
 * For the bus (not exported from the package): called with true when the socket opens and false when it drops, after
 * the `connect` handlers' `open` and `close`, so the page has set itself up before observers hear of it.
 */
export function onSocketChange(handler: (online: boolean) => void): () => void {
	socketListeners.add(handler);
	return () => void socketListeners.delete(handler);
}

/** Called with a short notice meant for the user (such as "Not connected." when a send is refused). Returns an unregister function. */
export function onNotice(handler: (text: string) => void): () => void {
	noticeListeners.add(handler);
	return () => void noticeListeners.delete(handler);
}

/**
 * Called each time switchSession points the connection at a session, with its id (undefined: the server's default),
 * so the page can record it in the address bar. Returns an unregister function.
 */
export function onSessionSwitch(handler: (id: string | undefined) => void): () => void {
	switchListeners.add(handler);
	return () => void switchListeners.delete(handler);
}

/** Tells the connection what the page knows; call it once, before `connect`. */
export function configureConnection(options: ConnectionOptions) {
	config = { host: options.host, secure: options.secure, createSocket: options.createSocket ?? ((url) => new WebSocket(url)) };
	token = options.token ?? null;
	canConnect = !!token || !!options.serverAuth;
	sessionId = options.sessionId;
}

/** The /ws URL: `token` only when there is one; `session` when the page shows a specific one. */
export function wsUrl(scheme: string, host: string, token: string | null, session?: string): string {
	const q = new URLSearchParams();
	if (token) q.set("token", token);
	if (session) q.set("session", session);
	const s = q.toString();
	return `${scheme}://${host}/ws${s ? `?${s}` : ""}`;
}

/** WebSocket.OPEN, without needing the WebSocket global. */
const OPEN = 1;

export const isOnline = () => ws?.readyState === OPEN;

/** Bytes queued on the socket and not yet sent (0 without a socket): a big message drains from here after `send`. */
export const bufferedAmount = () => ws?.bufferedAmount ?? 0;

/** Send a message to the server; false, after emitting a notice, when not connected or the message is too large to send. */
export function send(msg: ClientMessage): boolean {
	if (!isOnline()) {
		emit(noticeListeners, "Not connected.");
		return false;
	}
	let data: string;
	try {
		data = JSON.stringify(msg);
	} catch (e) {
		// Past the longest string the engine can build (large attachments).
		if (!(e instanceof RangeError)) throw e;
		emit(noticeListeners, "The message is too large to send; attach fewer or smaller files.");
		return false;
	}
	ws!.send(data);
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
	if (!config) throw new Error("configureConnection must run before connect");
	handlers = h;
	const socket = config.createSocket(wsUrl(config.secure ? "wss" : "ws", config.host, token, sessionId));
	ws = socket;
	socket.onopen = () => {
		retries = 0;
		h.open();
		emit(socketListeners, true);
	};
	socket.onmessage = (m) => h.message(JSON.parse(m.data));
	socket.onclose = () => {
		h.close();
		emit(socketListeners, false);
		retryTimer = setTimeout(() => connect(h), Math.min(5000, 500 * 2 ** retries++));
	};
}

/**
 * Shows another session (undefined: the server's default): reconnects, so its replay and state load, and tells
 * onSessionSwitch listeners so the page can record it. Does nothing when it is the session already shown and online.
 */
export function switchSession(id: string | undefined) {
	if (id === sessionId && isOnline()) return;
	const changed = id !== sessionId;
	sessionId = id;
	if (changed) handlers?.switched?.();
	emit(switchListeners, id);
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
