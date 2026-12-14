// The extension host of the application layer: the types an extension is written against and the per-client object it
// gets. The HTTP side of an extension (its `name` and route) belongs to the transport (see server.ts).

import type { Principal, Session, SessionManager } from "@get-ouroboros/ouroboros-core";
import type { AppClient, ClientState } from "./client.ts";
import { withId } from "./messages.ts";
import { extTopic, type Topics } from "./topics.ts";

/** What the server gives an extension. */
export interface ExtensionHost {
	sessions: SessionManager;
	/** Sends a message to the clients subscribed to the extension topic (see ExtensionClient.subscribe). Topics are
	 *  the extension's own: they cannot collide with the server's session, user or global topics. */
	publish(topic: string, msg: unknown): void;
}

/** What an extension reacts to in the application layer; all optional. */
export interface AppExtensionHandlers {
	/** A client message the server doesn't know, before the app's `onMessage`; return true when handled. Called synchronously
	 *  (messages of one client reach it in order); a throw is the client's `rejected` reply. */
	onMessage?(m: { type: string; [key: string]: unknown }, client: ExtensionClient): boolean;
	/** A client connected (its socket opened). */
	onConnect?(client: ExtensionClient): void;
	/** A client's socket closed. `client.session` may throw here: when the owner's sessions were all closed
	 *  (SessionManager.closeOwner) their sockets are closed with none left. */
	onDisconnect?(client: ExtensionClient): void;
	/** A session was removed. */
	onSessionRemoved?(e: { id: string; owner?: Principal; cwd: string }): void;
	/** The server stopped. */
	stop?(): void;
	/** The extension acts on the host itself (e.g. a shell). A `hosted` server doesn't add it: right after the factory
	 *  returns it, `stop` is called and the handlers are dropped. */
	hostWide?: boolean;
}

/** One client socket, the same object for the socket's whole life. */
export interface ExtensionClient {
	/** The session the client shows now (it changes when the client switches session). */
	readonly sessionId: string;
	readonly session: Session;
	/** The session's owner (undefined without users). */
	readonly owner: Principal | undefined;
	/** The authenticated user of this client. */
	readonly principal: Principal | undefined;
	send(msg: unknown): void;
	/** Replies to the message being handled: an object reply without its own `id` gets the request's `id` added. */
	reply(msg: unknown): void;
	subscribe(topic: string): void;
	unsubscribe(topic: string): void;
	isSubscribed(topic: string): boolean;
	/** Sends to the topic's subscribers other than this client. */
	publish(topic: string, msg: unknown): void;
}

/** The extension client plus the id of the request being handled, which `reply` echoes. */
export type ExtClient = ExtensionClient & { reqId?: string };

/** Each connected client's extension client, made on first use; it goes with the client object. */
const extClients = new WeakMap<AppClient, ExtClient>();

/** The extension client of a connected client, created once per client. */
export function extClientOf(client: AppClient, state: ClientState, sessions: SessionManager, topics: Topics): ExtClient {
	const known = extClients.get(client);
	if (known) return known;
	const send = (msg: unknown) => client.send(JSON.stringify(msg));
	const c: ExtClient = {
		get sessionId() { return state.id; },
		get session() { return sessions.get(state.id, client.principal).session; },
		get owner() { return sessions.ownerOf(state.id); },
		get principal() { return client.principal; },
		send,
		reply: (msg) => send(withId(msg, c.reqId)),
		subscribe: (t) => void topics.subscribe(client, extTopic(t)),
		unsubscribe: (t) => void topics.unsubscribe(client, extTopic(t)),
		isSubscribed: (t) => topics.isSubscribed(client, extTopic(t)),
		publish: (t, msg) => void topics.publish(extTopic(t), JSON.stringify(msg), client),
	};
	extClients.set(client, c);
	return c;
}
