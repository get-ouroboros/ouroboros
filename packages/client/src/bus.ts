// The message bus: handlers for server messages, observers of the session state and the connection, and requests
// that resolve with the server's reply. The page's main module feeds it (observeMessage, dispatchCustom, notifyState,
// notifySessionEvent); it follows the connection itself, so a drop always rejects pending requests. Extensions and
// views subscribe.

import type { SessionEvent, SessionState } from "@get-ouroboros/ouroboros-protocol";
import { onSocketChange, send } from "./connection.ts";

/** Any server or client message: an object with a `type`. Interfaces need no index signature. */
export type CustomMessage = { type: string };

/**
 * Per type, the registered handlers in registration order. For a type the page knows they all observe it;
 * for one it does not, only the latest handles it (a later registration replaces an earlier one).
 */
const handlers = new Map<string, ((m: CustomMessage) => void)[]>();
const stateHandlers = new Set<(state: SessionState) => void>();
const connectionHandlers = new Set<(online: boolean) => void>();
const sessionEventHandlers = new Set<(e: SessionEvent) => void>();

/** The types onSessionEvent reports: all but `state` (see onState). A record, so a new event type can't be forgotten. */
const SESSION_EVENTS: Record<Exclude<SessionEvent["type"], "state">, true> = {
	user: true,
	"steer-delivered": true,
	"steer-undelivered": true,
	"steer-cancelled": true,
	"turn-start": true,
	agent: true,
	"turn-end": true,
	phase: true,
	"loop-end": true,
	"outstanding-questions": true,
	"outstanding-withdrawn": true,
	"outstanding-resolved": true,
	permission: true,
	"permission-resolved": true,
	question: true,
	"question-resolved": true,
	cleared: true,
	rewound: true,
	info: true,
	error: true,
};

/** Runs every handler, so one that throws does not stop the others or the page. */
function each<T>(fns: Iterable<(v: T) => void>, v: T) {
	for (const fn of Array.from(fns)) {
		try {
			fn(v);
		} catch (e) {
			console.error(e);
		}
	}
}

/**
 * Handles server messages of `type`. For a type the page does not know, the handler replaces the transcript's
 * handling (one per type; a later registration replaces an earlier one until it is unregistered). For a type the
 * page knows (such as `rejected`, `state` or `sessions`), the handler observes it: the page's own handling still
 * runs, and every handler registered for the type runs, none replacing another. Returns an unregister function.
 */
export function onServerMessage<M extends { type: string } = CustomMessage>(type: M["type"], handler: (m: M) => void): () => void {
	const h = handler as unknown as (m: CustomMessage) => void;
	const list = handlers.get(type) ?? [];
	// The same function registered twice still gets one call per message (and one unregister removes it).
	handlers.set(type, [...list.filter((x) => x !== h), h]);
	return () => {
		const rest = (handlers.get(type) ?? []).filter((x) => x !== h);
		if (rest.length) handlers.set(type, rest);
		else handlers.delete(type);
	};
}

/** Called with each session state the server sends, after the page has rendered it. Returns an unregister function. */
export function onState(handler: (state: SessionState) => void): () => void {
	stateHandlers.add(handler);
	return () => void stateHandlers.delete(handler);
}

/** Called with true when the connection opens and false when it drops. Returns an unregister function. */
export function onConnection(handler: (online: boolean) => void): () => void {
	connectionHandlers.add(handler);
	return () => void connectionHandlers.delete(handler);
}

/**
 * Called with each live event of the shown session (such as `agent`, `turn-start` and `turn-end`), after the page has
 * rendered it (streamed text may still be animating in). It only observes: the transcript still renders the event, and
 * one that an onServerMessage handler took over is reported too. Events of a replayed history (on load, a reconnect or
 * a session switch) are not reported, and neither is `state` (use onState). A `rewound` event that carries `events` is
 * reported before the page rebuilds the transcript from them, which it does with the state that follows. Returns an
 * unregister function.
 */
export function onSessionEvent(handler: (e: SessionEvent) => void): () => void {
	sessionEventHandlers.add(handler);
	return () => void sessionEventHandlers.delete(handler);
}

/** For the page's main module: a live server message the page handled itself; every onServerMessage handler for its type observes it. */
export function observeMessage(m: CustomMessage) {
	settleRequest(m);
	const list = handlers.get(m.type);
	if (list) each(list, m);
}

/** For the page's main module: a state was rendered. */
export const notifyState = (state: SessionState) => each(stateHandlers, state);
/** For the page's main module: a live server message was handled; onSessionEvent observers hear of it when it is a session event. */
export function notifySessionEvent(m: CustomMessage) {
	if (Object.hasOwn(SESSION_EVENTS, m.type)) each(sessionEventHandlers, m as SessionEvent);
}
/** The connection opened (true) or dropped (false): a drop rejects every pending request; then observers hear of it. */
function connectionChanged(online: boolean) {
	if (!online) {
		const waiting = [...pending.values()];
		pending.clear();
		for (const p of waiting) p.reject(new Error("connection lost"));
	}
	each(connectionHandlers, online);
}
onSocketChange(connectionChanged);

/** Runs the handler registered for an unknown message type; false when there is none. */
export function dispatchCustom(m: CustomMessage): boolean {
	settleRequest(m);
	const h = handlers.get(m.type)?.at(-1);
	if (!h) return false;
	h(m);
	return true;
}

let lastId = 0;
/** A fresh request id, unique within the page. */
const newId = () => `r${Date.now().toString(36)}-${(++lastId).toString(36)}`;

/**
 * Sends a message the server's `onMessage` option (or a built-in handler) handles, with a generated string `id`
 * (unless `msg` has one) that the server echoes on its direct reply and on `rejected`. Returns that id.
 */
export function sendCustom<M extends { type: string; id?: string }>(msg: M): string {
	const id = msg.id ?? newId();
	send({ ...msg, id } as never);
	return id;
}

/** A server message answering a request: it echoes the request's id. */
export type Reply<M extends { type: string } = CustomMessage> = M & { id: string };
/** A request the server refused: `rejected` echoing the request's id. The rejection's `message` is the error's message. */
export class RequestRejected extends Error {
	constructor(readonly reply: Reply<{ type: "rejected"; message?: string }>) {
		super(reply.message ?? "rejected");
		this.name = "RequestRejected";
	}
}

const pending = new Map<string, { resolve: (m: Reply) => void; reject: (e: Error) => void }>();

/** Settles the request a server message answers, if any: `rejected` rejects it, any other type resolves it. */
function settleRequest(m: CustomMessage) {
	const id = (m as { id?: unknown }).id;
	if (typeof id !== "string") return;
	const p = pending.get(id);
	if (!p) return;
	pending.delete(id);
	if (m.type === "rejected") p.reject(new RequestRejected(m as Reply<{ type: "rejected"; message?: string }>));
	else p.resolve(m as Reply);
}

/**
 * Sends `msg` like sendCustom and resolves with the first server message echoing its id; rejects with
 * RequestRejected on a `rejected` echoing it, with a timeout error after `timeoutMs` (default 30s; 0 waits
 * forever), when the connection drops, and with `signal`'s reason when it aborts (which also forgets the request,
 * so a `timeoutMs: 0` request the server never answers directly can be cleaned up). Handlers registered for the
 * reply's type still run.
 */
export function request<R extends { type: string } = CustomMessage>(
	msg: { type: string; id?: string },
	{ timeoutMs = 30_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Reply<R>> {
	const id = msg.id ?? newId();
	return new Promise<Reply<R>>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => pending.get(id)?.reject(signal!.reason);
		const timer = timeoutMs > 0 ? setTimeout(() => pending.get(id)?.reject(new Error(`request ${msg.type} timed out`)), timeoutMs) : undefined;
		const done = <T>(fn: (v: T) => void) => (v: T) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			pending.delete(id);
			fn(v);
		};
		pending.set(id, { resolve: done(resolve as (m: Reply) => void), reject: done(reject) });
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			sendCustom({ ...msg, id });
		} catch (e) {
			pending.get(id)?.reject(e as Error);
		}
	});
}

/** Whether a request with this id is still waiting (for tests). */
export const isPending = (id: string) => pending.has(id);
