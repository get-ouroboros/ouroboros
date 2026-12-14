// The client side of the application layer: what the app needs from one connected client, whatever carries it (a
// WebSocket, a test double, another transport), and what a message handler is given.

import type { Principal, Session } from "@get-ouroboros/ouroboros-core";

/**
 * One connected client, as the application layer sees it: a way to write text to it, to ask whether it is still open,
 * and to close it. The transport adapts its socket to this and hands the same object to every `App` call for that
 * client (the app keys its per-client state on the object's identity).
 *
 * The app knows nothing about HTTP or sockets: authentication, the Host and Origin checks and the choice of session
 * happen before the transport calls `App.connect`.
 */
export interface AppClient {
	/** The authenticated user, as the transport identified them (undefined without users). Fixed for the client's life. */
	readonly principal?: Principal;
	/** The session the client asked to show; `App.connect` falls back to the first of the client's sessions when it is gone. */
	readonly sessionId: string;
	/** Writes one message (JSON text) to this client. Must not throw when the client is closed. */
	send(text: string): void;
	/** Whether the client can still receive messages. */
	isOpen(): boolean;
	/** Closes the client; a no-op when it is already closing. */
	close(code?: number, reason?: string): void;
}

/** What the app keeps per connected client. */
export interface ClientState {
	/** The session the client shows (resolved on connect; it does not change afterwards). */
	id: string;
	/** Whether the page is in the foreground: no phone notification is sent while one is. */
	active: boolean;
	/** Whether the client gets the feedback list (`feedbackVisible`, evaluated once on connect). */
	feedback: boolean;
	/** The last pending `authorizeMessage` of this client: the next message is authorized after it. */
	authTail?: Promise<void>;
}

/** What an `onMessage` handler gets besides the message. */
export interface MessageContext {
	/** The session the client shows. */
	sessionId: string;
	session: Session;
	/** The authenticated user of this client (see `authenticate`). */
	principal?: Principal;
	/** The client-supplied request `id` of the message, if it carried a string one. */
	id?: string;
	/** Replies to this client only. An object reply without its own `id` gets the request's `id` added. */
	reply: (msg: unknown) => void;
}
