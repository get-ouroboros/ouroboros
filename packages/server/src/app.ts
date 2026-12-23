// The application layer of the server: everything that happens between clients and the domain (sessions, settings,
// feedback, host controls, extensions), independent of how clients are carried. `startServer` (server.ts) adapts
// Bun's HTTP and WebSocket server to it; an embedder can drive it over another transport, and tests drive it with
// plain objects.
//
// The transport owns everything about requests: the Host, Origin and token checks, `authenticate`, routing, the page and
// its headers, and the WebSocket upgrade. It hands the app a client (see AppClient) per opened socket and calls
//
//   connect(client)          once the socket is open and the user is identified: sends the initial messages
//                            (replay, state, sessions, version, links, restartable, uploadLimit, settings, feedback,
//                            remote, update), lets the extensions and `onConnect` act, and subscribes the client to its topics;
//   message(client, raw)     for every message the client sends: parses it, checks its `id`, applies the hosted refusals
//                            and `authorizeMessage`, and dispatches it (see handle.ts);
//   disconnect(client)       when the socket closed.
//
// The app keeps its own topic registry (see topics.ts): a client is subscribed to its session's topic, the global
// topic and, with a principal, to its user's topic; `publish` reaches the open subscribers synchronously. It also
// follows the sessions, settings, feedback, updater and remote-control sources for as long as it runs and publishes
// their changes to the right topics, until `stop()`.

import { findEventImage, replayEvent, replayEvents, SessionManager, type FeedbackStore, type ManagedSession, type Principal, type Session, type SettingsStore } from "@get-ouroboros/ouroboros-core";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import { type EventNotification, eventNotification, type NotificationText, notificationTask } from "@get-ouroboros/ouroboros-protocol/notification";
import type { ClientMessage, HostLink } from "@get-ouroboros/ouroboros-protocol/types";
import type { AppClient, ClientState } from "./client.ts";
import { type AppExtensionHandlers, type ExtensionHost, extClientOf } from "./extensions.ts";
import { handle, type HandleContext, type MessageHandler } from "./handle.ts";
import { hostedRefusal, rejected, sanitizeLinks, withId } from "./messages.ts";
import { publishNtfy } from "./ntfy.ts";
import { createRestarter } from "./restart.ts";
import type { RemoteControl } from "./tailscale.ts";
import { extTopic, feedbackTopic, GLOBAL_TOPIC, sessionTopic, Topics, userTopic } from "./topics.ts";
import type { Updater } from "./update.ts";
import type { WakeLock } from "./wakelock.ts";

/** The ntfy tag (an emoji) of each kind of notification. */
const NTFY_TAGS: Record<EventNotification["kind"], string> = { urgent: "warning", notify: "bell", failed: "x", done: "white_check_mark" };

/** A remote hostname, lowercased. It goes into the CSP header, so only a plain DNS name is accepted. */
export function checkRemoteHost(hostname: string) {
	const h = hostname.toLowerCase();
	if (!/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) {
		throw new Error(`Invalid remote hostname "${hostname}": expected a DNS name.`);
	}
	return h;
}

/** The options of the app: those of `startServer` that concern clients and the host, minus everything about HTTP. The
 *  option documentation is on ServerOptions; the differences are noted here. */
export interface AppOptions<H extends AppExtensionHandlers = AppExtensionHandlers> {
	/** The sessions served; or a single `session` (then new sessions can't be created). One of the two is required. */
	sessions?: SessionManager;
	session?: Session;
	version?: string;
	/** Whether clients are users (the transport identifies them, `authenticate` in startServer): the sessions list then
	 *  goes only to the owners, shared settings and feedback are not broadcast when each user has their own, and a user
	 *  left with no session has their clients closed. */
	authenticated?: boolean;
	onFirstSession?: (principal: Principal) => void | Promise<void>;
	settingsFor?: (principal: Principal) => SettingsStore;
	feedbackFor?: (principal: Principal) => FeedbackStore;
	feedbackVisible?: (principal: Principal) => boolean;
	onFirstConnect?: () => void;
	settings?: SettingsStore;
	wakeLock?: WakeLock;
	feedback?: FeedbackStore;
	appName?: string;
	/** The text of phone notifications (default `eventNotification`). */
	notification?: NotificationText;
	onMessage?: MessageHandler;
	updater?: Updater;
	onConnect?: (send: (msg: unknown) => void, ctx: { sessionId: string; session: Session; principal?: Principal }) => void;
	/** The proxy's HTTPS name, when the page is also served through one (see ServerOptions.remote). */
	remote?: { hostname: string };
	remoteControl?: RemoteControl;
	onEnableRemote?: () => Promise<string>;
	onDisableRemote?: () => Promise<void>;
	onRestart?: () => Promise<() => unknown>;
	canRestart?: () => boolean;
	hosted?: boolean;
	authorizeMessage?: (msg: { type: string; [key: string]: unknown }, ctx: { principal?: Principal; sessionId: string }) => unknown | Promise<unknown>;
	links?: (principal: Principal | undefined) => HostLink[] | Promise<HostLink[]>;
	maxFileBytes?: (principal: Principal | undefined) => number;
	/** The extension factories, each called once, now. */
	extensions?: ((host: ExtensionHost) => H)[];
	/** Called with each extension's handlers right after they were accepted (a `hosted` app drops host-wide ones first), to
	 *  let the transport validate and route them. A throw stops the extensions created so far and fails `createApp`. */
	registerExtension?: (handlers: H) => void;
	/** The page's access token: it is in the address of the remote page and of phone notifications. */
	token: string;
	/** The port the transport listens on, for those addresses; read when needed, so it may be set after `createApp`. */
	port: () => number;
}

/** The application layer, as returned by `createApp`. */
export interface App {
	/** A client's socket is open: sends its initial messages and subscribes it. Returns false when the client was refused
	 *  (its user has no session left); it is then closed and needs no `disconnect`. */
	connect(client: AppClient): boolean;
	/** A message the client sent, as text; framing and errors are answered to the client itself, nothing is thrown. */
	message(client: AppClient, raw: string | { toString(): string }): void;
	/** A client's socket closed. A client that was refused (or never connected) is ignored. */
	disconnect(client: AppClient): void;
	/** Sends a message to every connected client, whatever session it shows; with `principal`, only to that user's clients. */
	publish<Message extends { type: string }>(msg: Message, principal?: Principal): void;
	/** Stops following sources, cancels a pending restart and stops the extensions. Clients are not closed. */
	stop(): void;
	/** The sessions served. */
	readonly sessions: SessionManager;
	/** Opens a user's first session when they have none (`onFirstSession`, else a default one); undefined when nothing is
	 *  to wait for. Concurrent calls for one user share it. */
	ensureSession(principal: Principal): Promise<void> | undefined;
	/** The id of the session a client asking for `requested` (or the default) gets; throws when the user has none. */
	resolveSession(requested: string | null | undefined, principal?: Principal): string;
	/** The image file an agent of that session read at `path`, or undefined when there is no such session or image. */
	readImage(requested: string | null | undefined, principal: Principal | undefined, path: string): { path: string; mimeType: string } | undefined;
	/** An image of the replayed history by its content key, from whichever session of the user has it. */
	eventImage(principal: Principal | undefined, ref: string): ReturnType<typeof findEventImage>;
	/** The proxy's hostname, once `remote` or the remote control set it (lowercased). */
	readonly remoteHost: string | undefined;
	/** `<remoteHost>` or `<remoteHost>:<port>`: the authority the proxy is reached at when the server listens on `port`. */
	remoteAuthority(port: number): string | undefined;
	/** The page's address through the proxy, when a hostname is set. */
	readonly remoteUrl: string | undefined;
	/** Accepts the proxy's hostname from now on. */
	enableRemote(hostname: string): void;
	/** Tells every client whether the proxy serves `remoteUrl` now. */
	setRemoteLive(live: boolean): void;
}

/** Builds the application layer; see the module comment. Throws on an invalid `remote` hostname, without `sessions` or
 *  `session`, or when `registerExtension` throws. */
export function createApp<H extends AppExtensionHandlers = AppExtensionHandlers>(options: AppOptions<H>): App {
	const { sessions: given, session: single, version, authenticated = false, onFirstSession, settingsFor: givenSettingsFor, feedbackFor, feedbackVisible, onFirstConnect, settings: givenSettings, wakeLock: givenWakeLock, feedback, appName: givenAppName, notification = eventNotification, onMessage, updater: givenUpdater, onConnect, remote: givenRemote, remoteControl: givenRemoteControl, onEnableRemote: givenEnableRemote, onDisableRemote: givenDisableRemote, onRestart: givenOnRestart, canRestart: givenCanRestart, hosted = false, authorizeMessage, links, maxFileBytes, extensions = [], registerExtension, token, port } = options;
	// A hosted server has no host-wide controls: whatever the embedder passed for them is ignored (see HOST_WIDE_TYPES).
	const settingsFor = hosted ? undefined : givenSettingsFor;
	const settings = hosted ? undefined : givenSettings;
	const wakeLock = hosted ? undefined : givenWakeLock;
	const updater = hosted ? undefined : givenUpdater;
	const remote = hosted ? undefined : givenRemote;
	const remoteControl = hosted ? undefined : givenRemoteControl;
	const onRestart = hosted ? undefined : givenOnRestart;
	const canRestart = hosted ? undefined : givenCanRestart;
	/** Blank counts as unset, as it does for the page (which falls back to "Ouroboros" for an empty <title>). */
	const appName = givenAppName?.trim() || undefined;
	// This process's id, sent with the version so a page can tell a restart that kept the version.
	const boot = crypto.randomUUID();
	// Set at startup or later by enableRemote.
	let remoteHost = remote && checkRemoteHost(remote.hostname);
	// "live" while the proxy serves remoteHost (pages get { type: "remote", url }), "stopped" once it exited on its own
	// rather than through disable (pages get { type: "remote", stopped: true }); both are sent on connect and on change.
	let remoteState: "off" | "live" | "stopped" = remoteHost !== undefined ? "live" : "off";
	const remoteAuthority = (p: number) => (remoteHost === undefined ? undefined : p === 443 ? remoteHost : `${remoteHost}:${p}`);
	const remoteUrl = () => (remoteHost !== undefined ? `https://${remoteAuthority(port())}/?token=${token}` : undefined);
	const remoteMsg = () => JSON.stringify({ type: "remote", ...(remoteState === "live" ? { url: remoteUrl() } : remoteState === "stopped" && { stopped: true }) });
	const setRemoteState = (next: typeof remoteState) => {
		remoteState = next;
		publish(GLOBAL_TOPIC, remoteMsg());
	};
	const onEnableRemote = remoteControl
		? async () => {
				await remoteControl.enable(port());
				return remoteUrl()!;
			}
		: hosted ? undefined : givenEnableRemote;
	const onDisableRemote = remoteControl
		? async () => {
				await remoteControl.disable();
				// After an unexpected exit there was no proxy left to stop, so disable() emitted nothing: clear the stopped state here.
				if (remoteState === "stopped") setRemoteState("off");
			}
		: hosted ? undefined : givenDisableRemote;
	const sessions = given ?? new SessionManager();
	if (!given) {
		if (!single) throw new Error("startServer needs sessions or a session.");
		sessions.add("main", () => single);
	}
	const topics = new Topics();
	const publish = (topic: string, text: string) => topics.publish(topic, text);
	let connected = false;
	const sessionsMsg = (principal?: Principal) =>
		JSON.stringify({ type: "sessions", sessions: sessions.list(principal), ...(sessions.root && { root: sessions.root, folders: sessions.folders(principal) }), ...(hosted && { hosted: true }) });
	const settingsMsg = (store: SettingsStore | undefined = settings) => store && JSON.stringify({ type: "settings", settings: store.get(), ...(wakeLock && { status: wakeLock.status() }) });
	const feedbackMsg = (store: FeedbackStore | undefined = feedback) => store && JSON.stringify({ type: "feedback", entries: store.list(), path: store.path });
	/** The per-user stores resolved so far, each followed once (its changes go to the user's topic); unfollowed on stop(). */
	const userSettings = new Map<Principal, SettingsStore>();
	const userFeedback = new Map<Principal, FeedbackStore>();
	const userOffs: (() => void)[] = [];
	/** The store a connection of `principal` uses: their own from `forUser` (resolved and followed once, cached in
	 *  `cache`), else the shared one. */
	const perUser = <S extends { subscribe(fn: () => void): () => void }>(shared: S | undefined, forUser: ((p: Principal) => S) | undefined, cache: Map<Principal, S>, format: (s: S) => string | undefined, topicOf: (p: Principal) => string = userTopic) =>
		(principal?: Principal): S | undefined => {
			if (principal === undefined || !forUser) return shared;
			let store = cache.get(principal);
			if (!store) {
				const s = (store = forUser(principal));
				cache.set(principal, s);
				userOffs.push(s.subscribe(() => {
					const m = format(s);
					if (m) publish(topicOf(principal), m);
				}));
			}
			return store;
		};
	const settingsOf = perUser(settings, settingsFor, userSettings, settingsMsg);
	const feedbackOf = perUser(feedback, feedbackFor, userFeedback, feedbackMsg, feedbackTopic);
	/** Whether the shared settings/feedback reach every client: not when each user has their own. */
	const sharedBroadcast = (own: unknown) => !(authenticated && own);
	/** Users whose first session is being opened (onFirstSession, else a default one), so concurrent connects share it. */
	const starting = new Map<Principal, Promise<void>>();
	const ensureSession = (principal: Principal): Promise<void> | undefined => {
		// A pending start first: onFirstSession may have added the session and still be setting it up (or about to fail).
		const pending = starting.get(principal);
		if (pending) return pending;
		if (sessions.all(principal).length) return undefined;
		const p = (async () => {
			await onFirstSession?.(principal);
			if (!sessions.all(principal).length) sessions.create(undefined, principal);
		})().finally(() => starting.delete(principal));
		starting.set(principal, p);
		return p;
	};

	/** The connected clients (opened and not yet closed); ntfy notifications are only sent while none of them is active
	 *  (a page in the foreground notifies itself). */
	const clients = new Map<AppClient, ClientState>();
	/** Whether a page is active: one of `owner`'s, or any when the session has no owner. */
	const anyActive = (owner?: Principal) => [...clients].some(([c, s]) => s.active && (owner === undefined || c.principal === owner));
	const restarter = createRestarter({ updater, onRestart, canRestart, boot });

	/** The extensions' handlers (accepted ones only). */
	const exts: H[] = [];
	try {
		for (const ext of extensions) {
			const h = ext({ sessions, publish: (t, msg) => void publish(extTopic(t), JSON.stringify(msg)) });
			if (hosted && h.hostWide) {
				// It acts on the host itself: a hosted server doesn't add it.
				h.stop?.();
				continue;
			}
			exts.push(h);
			registerExtension?.(h);
		}
	} catch (e) {
		for (const x of exts) {
			try {
				x.stop?.();
			} catch {
				// the startup error is the one to report
			}
		}
		throw e;
	}

	/** The page's address for a session in a notification: only while `tailscale serve` serves it (a dead link would
	 *  only leak the token). */
	const clickUrl = (id?: string) => {
		const u = remoteState === "live" ? remoteUrl() : undefined;
		return u && (id ? `${u}&session=${encodeURIComponent(id)}` : u);
	};
	const handleCtx: HandleContext = { sessions, topics, exts, settingsOf, clickUrl, appName: appName ?? "Ouroboros", feedbackOf, onMessage, onEnableRemote, onDisableRemote, requestRestart: restarter.requestRestart, installUpdate: restarter.installUpdate, checkUpdate: restarter.checkUpdate };
	/** Publishes a phone notification (ntfy) for events the page would notify about (notify.ts), unless a page is active. */
	const notifyPhone = (id: string, session: Session, e: SessionEvent) => {
		try {
			const owner = sessions.ownerOf(id);
			const cfg = settingsOf(owner)?.get();
			if (!cfg?.ntfyUrl || anyActive(owner)) return;
			const n = notification(e, session.inLoop);
			if (!n) return;
			const task = notificationTask(session.title ?? session.lastTask);
			const click = clickUrl(id);
			void publishNtfy(
				{ url: cfg.ntfyUrl, token: cfg.ntfyToken },
				{ title: n.title, message: task ? `${task}\n${n.detail}` : n.detail, priority: n.kind === "urgent" ? 4 : 3, ...(click && { click }), tags: [NTFY_TAGS[n.kind]] },
			).catch(() => {});
		} catch {
			// a notification must never break the session
		}
	};
	/** Per-session event forwarding, set up for every session as it is added. */
	const attached = new Map<string, () => void>();
	const attach = (id: string) => {
		const { session } = sessions.get(id);
		const offs = [session.subscribe((e) => publish(sessionTopic(id), JSON.stringify(replayEvent(session, e)))), session.subscribeBtw((e) => publish(sessionTopic(id), JSON.stringify(e)))];
		if (settings || settingsFor) offs.push(session.subscribe((e) => notifyPhone(id, session, e)));
		session.startUsagePolling();
		attached.set(id, () => {
			for (const off of offs) off();
			session.stopUsagePolling();
		});
	};
	for (const { id } of sessions.all()) attach(id);
	const publishSettings = () => {
		if (!sharedBroadcast(settingsFor)) return;
		const sm = settingsMsg();
		if (sm) publish(GLOBAL_TOPIC, sm);
	};
	const unsubs = [
		sessions.subscribe((e) => {
			if (e.type === "added") attach(e.id);
			// The id-less "reordered" only republishes the folder order below.
			if (e.type === "removed") {
				attached.get(e.id)?.();
				attached.delete(e.id);
				for (const x of exts) x.onSessionRemoved?.({ id: e.id, owner: e.owner, cwd: e.cwd });
			}
			// Owned sessions' changes go to their owner; unowned ones to everyone, unless every client is a user.
			if (e.owner !== undefined) publish(userTopic(e.owner), sessionsMsg(e.owner));
			if (!authenticated) publish(GLOBAL_TOPIC, sessionsMsg());
			// An owner left with no session was dropped by closeOwner (close() always leaves a replacement): their
			// pages must not keep a live socket. close() on a closing client is a no-op, so the repeated events
			// of one closeOwner close each client once.
			if (e.type === "removed" && authenticated && e.owner !== undefined && sessions.all(e.owner).length === 0) {
				for (const c of clients.keys()) if (c.principal === e.owner && c.isOpen()) c.close(1008, "Session closed");
			}
		}),
		settings?.subscribe(publishSettings),
		wakeLock?.subscribe(() => {
			publishSettings();
			for (const [p, store] of userSettings) {
				const m = settingsMsg(store);
				if (m) publish(userTopic(p), m);
			}
		}),
		updater?.subscribe((status) => {
			publish(GLOBAL_TOPIC, JSON.stringify({ type: "update", status }));
			if (!onRestart) return;
			const msg = restarter.restartableChange();
			if (msg) publish(GLOBAL_TOPIC, msg);
		}),
		remoteControl?.subscribe((e) => {
			if (e.type === "starting") remoteHost = checkRemoteHost(e.hostname);
			else {
				setRemoteState(e.live ? (remoteHost !== undefined ? "live" : "off") : e.unexpected ? "stopped" : "off");
			}
		}),
		feedback?.subscribe(() => {
			if (!sharedBroadcast(feedbackFor)) return;
			const fm = feedbackMsg();
			if (fm) publish(feedbackTopic(), fm);
		}),
	];

	const connect = (client: AppClient): boolean => {
		// The session may have closed between the transport's choice and now: fall back to the first one.
		const principal = client.principal;
		let found: ManagedSession;
		try {
			found = sessions.get(client.sessionId, principal);
		} catch {
			// The user's sessions were all closed (closeOwner) in between.
			client.close();
			return false;
		}
		const { id, session } = found;
		let feedbackShown = true;
		if (principal !== undefined && feedbackVisible) {
			try {
				feedbackShown = feedbackVisible(principal);
			} catch (e) {
				console.error("feedbackVisible failed:", e);
				feedbackShown = false;
			}
		}
		const state: ClientState = { id, active: false, feedback: feedbackShown };
		clients.set(client, state);
		const send = (msg: unknown) => client.send(JSON.stringify(msg));
		// The open side chats' events ride along (sent synchronously before subscribing, so no live event can duplicate or fall between).
		const btw = session.btwHistory();
		send({ type: "replay", events: replayEvents(session, session.history()), sessionId: id, ...(btw.length && { btw }) });
		send({ type: "state", state: session.snapshot() });
		client.send(sessionsMsg(principal));
		if (version) send({ type: "version", version, boot });
		if (links) {
			const sendLinks = (list: unknown) => {
				if (client.isOpen()) send({ type: "links", links: sanitizeLinks(list) });
			};
			try {
				const r = links(principal);
				if (r instanceof Promise) r.then(sendLinks, (e) => console.error("links failed:", e));
				else sendLinks(r);
			} catch (e) {
				console.error("links failed:", e);
			}
		}
		if (onRestart) client.send(restarter.restartableMsg());
		if (maxFileBytes) {
			// Not a host-wide control, so `hosted` keeps it. Before the settings message, whose limit it overrides.
			try {
				const n: unknown = maxFileBytes(principal);
				// JSON can't carry Infinity.
				if (typeof n === "number" && n >= 0) send({ type: "uploadLimit", maxFileBytes: n === Infinity ? "unlimited" : n });
				else console.warn("maxFileBytes returned an invalid limit:", n);
			} catch (e) {
				console.error("maxFileBytes failed:", e);
			}
		}
		const sm = settingsMsg(settingsOf(principal));
		if (sm) client.send(sm);
		if (feedbackShown) {
			const fm = feedbackMsg(feedbackOf(principal));
			if (fm) client.send(fm);
			topics.subscribe(client, feedbackTopic(feedbackFor && principal !== undefined ? principal : undefined));
		}
		if (remoteState !== "off") client.send(remoteMsg());
		if (updater) send({ type: "update", status: updater.get() });
		for (const x of exts) x.onConnect?.(extClientOf(client, state, sessions, topics));
		onConnect?.(send, { sessionId: id, session, ...(principal !== undefined && { principal }) });
		topics.subscribe(client, sessionTopic(id));
		topics.subscribe(client, GLOBAL_TOPIC);
		if (principal !== undefined) topics.subscribe(client, userTopic(principal));
		if (!connected) {
			connected = true;
			onFirstConnect?.();
		}
		return true;
	};

	const disconnect = (client: AppClient) => {
		// A client refused in connect() was never added: it has no onConnect to pair with.
		const state = clients.get(client);
		if (!state) return;
		clients.delete(client);
		try {
			const ext = extClientOf(client, state, sessions, topics);
			// One extension that throws must not keep the others from hearing of it.
			for (const x of exts) {
				try {
					x.onDisconnect?.(ext);
				} catch (e) {
					console.error("extension onDisconnect failed:", e);
				}
			}
		} finally {
			// The client is gone either way: nothing may keep publishing to it.
			topics.drop(client);
		}
	};

	const message = (client: AppClient, raw: string | { toString(): string }) => {
		const state = clients.get(client);
		// Nothing acts for a client that is not connected (never was, or is gone).
		if (!state) return;
		const send = (msg: unknown) => client.send(JSON.stringify(msg));
		let m: ClientMessage | undefined;
		try {
			m = JSON.parse(String(raw)) as ClientMessage;
		} catch (e) {
			send(rejected(e));
			return;
		}
		const reqId = m && typeof m === "object" ? (m as { id?: unknown }).id : undefined;
		if (reqId !== undefined && typeof reqId !== "string") {
			send(rejected(new Error("A message's `id` must be a string.")));
			return;
		}
		// Every direct reply echoes the request id, unless it carries an `id` of its own.
		const reply = (msg: unknown) => send(withId(msg, reqId));
		const dispatch = (msg: ClientMessage) => {
			const refusal = hosted ? hostedRefusal(msg) : undefined;
			if (refusal) {
				send(rejected(new Error(refusal), reqId));
				return;
			}
			handle(handleCtx, client, state, msg, reply, reqId).catch((e) => send(rejected(e, reqId)));
		};
		if (!authorizeMessage) {
			dispatch(m);
			return;
		}
		// The hook is typed to get an object with a string `type`: anything else is refused before it runs.
		if (!m || typeof m !== "object" || Array.isArray(m)) {
			send(rejected(new Error("Expected a JSON object message."), reqId));
			return;
		}
		if (typeof (m as { type?: unknown }).type !== "string") {
			send(rejected(new Error("A message needs a string `type`."), reqId));
			return;
		}
		const msg = m;
		// A verdict that settles after the client left is dropped: nothing may act for a client that is gone
		// (an extension would see a message after its onDisconnect).
		const open = () => clients.has(client);
		// The verdict: proceed unchanged, proceed with a rewrite, or refuse. Never throws.
		const proceed = (res: unknown) => {
			if (!open()) return;
			if (res === undefined || res === true) dispatch(msg);
			else if (res && typeof res === "object" && typeof (res as { type?: unknown }).type === "string") dispatch(res as ClientMessage);
			else send(rejected(new Error("Not allowed."), reqId));
		};
		const refuse = (e: unknown) => void (open() && send(rejected(e, reqId)));
		// Skipped once the client left (its queued messages are dropped; proceed ignores the false).
		const authorize = () => (open() ? authorizeMessage(msg as never, { ...(client.principal !== undefined && { principal: client.principal }), sessionId: state.id }) : false);
		// Authorization is chained per client so messages reach `handle` in arrival order even with an async hook;
		// `handle` itself is not awaited, so a slow handler never delays later messages.
		const chain = (p: Promise<unknown>) => {
			const tail: Promise<void> = p.then(proceed, refuse).then(() => {
				if (state.authTail === tail) state.authTail = undefined;
			});
			state.authTail = tail;
		};
		if (state.authTail) {
			chain(state.authTail.then(authorize));
			return;
		}
		let res: unknown;
		try {
			res = authorize();
		} catch (e) {
			refuse(e);
			return;
		}
		if (res && typeof (res as { then?: unknown }).then === "function") chain(Promise.resolve(res));
		else proceed(res);
	};

	return {
		connect,
		message,
		disconnect,
		publish<Message extends { type: string }>(msg: Message, principal?: Principal) {
			publish(principal === undefined ? GLOBAL_TOPIC : userTopic(principal), JSON.stringify(msg));
		},
		stop() {
			restarter.stop();
			for (const u of unsubs) u?.();
			for (const off of userOffs) off();
			userOffs.length = 0;
			for (const off of attached.values()) off();
			attached.clear();
			for (const x of exts) x.stop?.();
		},
		sessions,
		ensureSession,
		resolveSession: (requested, principal) => sessions.get(requested, principal).id,
		readImage(requested, principal, path) {
			let found: Session;
			try {
				found = sessions.get(requested, principal).session;
			} catch {
				return undefined;
			}
			return found.readImage(path);
		},
		// A ref is a content key behind the token, so it names no session: whichever has it serves it (from memory,
		// else from a saved-image store, which sessions usually share), and the browser caches it once for all.
		eventImage: (principal, ref) => findEventImage(sessions.all(principal).map((s) => s.session), ref, { owned: principal !== undefined }),
		get remoteHost() {
			return remoteHost;
		},
		remoteAuthority,
		get remoteUrl() {
			return remoteUrl();
		},
		enableRemote(hostname) {
			remoteHost = checkRemoteHost(hostname);
		},
		setRemoteLive(live) {
			setRemoteState(live && remoteHost !== undefined ? "live" : "off");
		},
	};
}
