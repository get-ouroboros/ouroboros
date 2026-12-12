// HTTP + WebSocket server for the web UI, bound to 127.0.0.1; optionally also reached through a local HTTPS reverse proxy.

import { readFileSync } from "node:fs";
import { compiled } from "./compiled.ts";
import type { FeedbackStore } from "./feedback.ts";
import { publishNtfy } from "./ntfy.ts";
import { findEventImage, replayEvent, replayEvents } from "./replay-images.ts";
import type { WorkspacePrefsStore } from "./persist.ts";
import type { Session } from "./session.ts";
import { SessionManager } from "./sessions.ts";
import { parseNtfyToken, parseNtfyUrl, type SettingsStore } from "./settings.ts";
import { TerminalManager, isTerminalReply } from "./terminal.ts";
import type { WakeLock } from "./wakelock.ts";
import type { RemoteControl } from "./tailscale.ts";
import type { Updater } from "./update.ts";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import { eventNotification, notificationTask } from "@get-ouroboros/ouroboros-protocol/notification";
import { IMAGE_TYPES, MAX_FILE_BYTES, MAX_FILES, MAX_IMAGE_BYTES, MAX_IMAGES, type ClientMessage, type QuestionAnswer } from "@get-ouroboros/ouroboros-protocol/types";

/** The indices an edit leaves out (client input): integer lists only, anything else is ignored. */
function editDrop(raw: unknown): { images?: number[]; files?: number[] } | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	return { images: integers(o.images), files: integers(o.files) };
}
const integers = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : undefined);

/** Largest WebSocket message: a full set of base64 images and files plus text. */
export const MAX_MESSAGE_BYTES = Math.ceil(((MAX_IMAGES * MAX_IMAGE_BYTES + MAX_FILES * MAX_FILE_BYTES) * 4) / 3) + 1024 * 1024;

/** "/" or a hashed Vite asset; anything else (including path traversal) is not served. */
const ROOT_FILES = new Set(["/sw.js", "/manifest.webmanifest", "/apple-touch-icon.png", "/icon-192.png", "/icon-512.png"]);
const webFile = (path: string) => (path === "/" ? "index.html" : ROOT_FILES.has(path) ? path.slice(1) : /^\/assets\/[\w.-]+$/.test(path) && !path.includes("..") ? path.slice(1) : undefined);

/** A client message the server does not know, as `onMessage` gets it: unchecked beyond having a string `type`. */
export type CustomMessage = { type: string; [key: string]: unknown };

/** M: the message type `onMessage` declares it handles (default CustomMessage). The server only checks `type` is a
 *  string, so a handler for a narrower M must still validate the fields it reads. */
export interface ServerOptions<M extends { type: string } = CustomMessage> {
	/** The sessions served; or a single `session` (then new sessions can't be created). */
	sessions?: SessionManager;
	session?: Session;
	/** Full app version shown in the sidebar, e.g. "0.1.1 37e8d64 (dev)"; the page shows its package version without it. */
	version?: string;
	/** 0 picks a free port (tests). */
	port: number;
	/** The `<label>.localhost` name the page is reached at; a fresh random one per launch by default. */
	host?: string;
	token?: string;
	/** Called once, when the first WebSocket client connects. */
	onFirstConnect?: () => void;
	/** Global settings and the launch's settings (Loop on/off), and the wake lock they drive; the page can view and change them. */
	settings?: SettingsStore;
	wakeLock?: WakeLock;
	/** Feedback agents filed about the harness; the page lists it. */
	feedback?: FeedbackStore;
	/** Per-directory preferences: the page's Loop switch changes are saved there. */
	workspacePrefs?: WorkspacePrefsStore;
	/** Directory of the built web UI (index.html and assets/), e.g. `webDir` from @get-ouroboros/ouroboros-web. Unused when compiled. */
	webDir?: string;
	/** Product name shown as the page title (default "Ouroboros"). */
	appName?: string;
	/**
	 * Handles a client message type this server does not know. Return true when handled;
	 * false (or no handler) rejects it as unknown. Throwing rejects it with the error's message.
	 * The message is only checked to have a string `type`; declaring a narrower M is the handler's claim.
	 */
	onMessage?: (msg: M, ctx: MessageContext) => boolean | Promise<boolean>;
	/** Self-update for the app (see Updater): answers { type: "checkUpdate" } and { type: "installUpdate" }, sends
	 *  { type: "update", status } to each client on connect and to all clients whenever the status changes. Starting and
	 *  stopping the automatic checks (updater.start()/stop()) stays with the app. */
	updater?: Updater;
	/** Called for each client after its replay, state, sessions, settings and feedback messages; `send` writes to that client only. */
	onConnect?: (send: (msg: unknown) => void, ctx: { sessionId: string; session: Session }) => void;
	/** Also serve the page at https://<hostname>:<port> (the server's own port), for a TLS-terminating reverse proxy
	 *  in front of this loopback server, e.g. `tailscale serve`. The proxy must pass the Host header through. */
	remote?: { hostname: string };
	/** Tailscale remote control: the server follows its events (the tailnet name, whether the proxy is live) and answers
	 *  { type: "enableRemote" } and { type: "disableRemote" } with it, so onEnableRemote/onDisableRemote aren't needed.
	 *  server.stop() only unsubscribes; stopping the RemoteControl stays with the app. */
	remoteControl?: RemoteControl;
	/** Handles { type: "enableRemote" }: serves the page remotely, resolving to its URL. Without it, the request fails. */
	onEnableRemote?: () => Promise<string>;
	/** Handles { type: "disableRemote" }: stops serving the page remotely (a no-op when it is off). Without it, the request fails. */
	onDisableRemote?: () => Promise<void>;
	/** Handles { type: "restart" } (the composer's /restart): gets ready to restart (e.g. rebuilds the web UI) and resolves
	 *  to the function that restarts the process (e.g. on the same host, port and token, so open pages reconnect). The
	 *  server replies { type: "restarted" } first and calls it about 100 ms later. It refuses (with an error) while
	 *  `updater` is installing an update. Rejecting replies
	 *  { type: "restarted", error: message }. Without it the page doesn't offer /restart and the request goes to `onMessage`. */
	onRestart?: () => Promise<() => unknown>;
	/** Whether the page offers /restart right now (default: always, when `onRestart` is set). Re-evaluated on connect and
	 *  whenever `updater`'s status changes, e.g. a binary that restarts only into a downloaded update. `onRestart` still
	 *  makes the final call (it can reject). */
	canRestart?: () => boolean;
	/** argv of the terminal's shell instead of $SHELL -l (tests). */
	terminalShell?: string[];
}

/** What an `onMessage` handler gets besides the message. */
export interface MessageContext {
	/** The session the client shows. */
	sessionId: string;
	session: Session;
	/** The client-supplied request `id` of the message, if it carried a string one. */
	id?: string;
	/** Replies to this client only. An object reply without its own `id` gets the request's `id` added. */
	reply: (msg: unknown) => void;
}

/** Per-socket data: the session shown, and whether the page is in the foreground (no phone notification then). */
interface WsData {
	id: string;
	active: boolean;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const topic = (id: string) => `session:${id}`;
const GLOBAL_TOPIC = "global";
/** Clients attached to a session's terminal (termOpen), as opposed to those merely showing the session. */
const termTopic = (cwd: string) => `term:${cwd}`;

/** A remote hostname, lowercased. It goes into the CSP header, so only a plain DNS name is accepted. */
function checkRemoteHost(hostname: string) {
	const h = hostname.toLowerCase();
	if (!/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) {
		throw new Error(`Invalid remote hostname "${hostname}": expected a DNS name.`);
	}
	return h;
}

/** The text of the built index.html, or undefined when it is missing or unreadable. */
function readIndex(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

export function startServer<M extends { type: string } = CustomMessage>({ sessions: given, session: single, port, host = randomLocalhost(), token = crypto.randomUUID(), onFirstConnect, settings, wakeLock, feedback, workspacePrefs, webDir, appName: givenAppName, onMessage, onConnect, updater, remote, remoteControl, onEnableRemote: givenEnableRemote, onDisableRemote: givenDisableRemote, onRestart, canRestart, version, terminalShell }: ServerOptions<M>) {
	/** Blank counts as unset, as it does for the page (which falls back to "Ouroboros" for an empty <title>). */
	const appName = givenAppName?.trim() || undefined;
	// Vite's index.html names content-hashed assets, so it changes with every build that changes anything. The page is read from
	// disk per request, so a rebuild under a running server serves a newer page than this process understands; remembering the
	// page we started with lets us tell each new socket (see `outdated` in `open`).
	const indexPath = !compiled && webDir ? `${webDir}/index.html` : undefined;
	// Unset when the UI was not built yet at startup: the first build a page then sees is the one this process serves.
	let startupIndex = indexPath ? readIndex(indexPath) : undefined;
	if (!isLocalHost(host)) throw new Error(`Invalid host "${host}": expected <label>.localhost.`);
	// This process's id, sent with the version so a page can tell a restart that kept the version.
	const boot = crypto.randomUUID();
	// Set at startup or later by enableRemote.
	let remoteHost = remote && checkRemoteHost(remote.hostname);
	// Whether the proxy is serving remoteHost: pages then get { type: "remote", url } (on connect and on change).
	let remoteLive = remoteHost !== undefined;
	const remoteUrl = () => (remoteHost !== undefined ? `https://${remoteAuthority(server.port!)}/?token=${token}` : undefined);
	const remoteMsg = () => JSON.stringify({ type: "remote", ...(remoteLive && { url: remoteUrl() }) });
	const onEnableRemote = remoteControl
		? async () => {
				await remoteControl.enable(server.port!);
				return remoteUrl()!;
			}
		: givenEnableRemote;
	const onDisableRemote = remoteControl
		? async () => {
				await remoteControl.disable();
			}
		: givenDisableRemote;
	const remoteAuthority = (p: number) => (p === 443 ? remoteHost : `${remoteHost}:${p}`);
	const sessions = given ?? new SessionManager();
	if (!given) {
		if (!single) throw new Error("startServer needs sessions or a session.");
		sessions.add("main", () => single);
	}
	let connected = false;
	const sessionsMsg = () => JSON.stringify({ type: "sessions", sessions: sessions.list(), ...(sessions.root && { root: sessions.root, folders: sessions.folders() }) });
	const settingsMsg = () => settings && JSON.stringify({ type: "settings", settings: settings.get(), ...(wakeLock && { status: wakeLock.status() }) });
	const feedbackMsg = () => feedback && JSON.stringify({ type: "feedback", entries: feedback.list(), path: feedback.path });

	const terminals = new TerminalManager({
		data: (cwd, data) => server.publish(termTopic(cwd), JSON.stringify({ type: "termData", data })),
		exit: (cwd, code, signal) => server.publish(termTopic(cwd), JSON.stringify({ type: "termExit", code, ...(signal && { signal }) })),
	}, terminalShell);

	/** Every attached xterm answers a program's terminal query, but the program wants one reply: per cwd, only the socket that last
	 *  opened/restarted the terminal or sent it input may send replies. Others' reply-only input is dropped. A responder that
	 *  detaches or closes is forgotten, and the next attached socket to send anything (a reply included) takes over. */
	const responders = new Map<string, Bun.ServerWebSocket<WsData>>();
	/** Open sockets; ntfy notifications are only sent while none of them is active (a page in the foreground notifies itself). */
	const sockets = new Set<Bun.ServerWebSocket<WsData>>();
	const anyActive = () => [...sockets].some((w) => w.data.active);

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		async fetch(req, srv) {
			// DNS-rebinding guard: only loopback names reach the page. The random .localhost name is the one
			// printed; 127.0.0.1 and localhost stay accepted so persisted UI state (drafts, preferences in
			// localStorage) can still be reached on a stable origin.
			// With `remote`, the proxy's HTTPS name is accepted too (the proxy only listens on the tailnet/loopback side).
			const reqHost = req.headers.get("host") ?? "";
			const proxied = remoteHost !== undefined && reqHost === remoteAuthority(srv.port!);
			if (!proxied && reqHost !== `${host}:${srv.port}` && reqHost !== `127.0.0.1:${srv.port}` && reqHost !== `localhost:${srv.port}`) {
				return new Response("Forbidden: unexpected Host header\n", { status: 403 });
			}
			const url = new URL(req.url);
			if (url.pathname === "/ws") {
				if (req.headers.get("origin") !== `${proxied ? "https" : "http"}://${reqHost}`) return new Response("Forbidden: bad Origin\n", { status: 403 });
				if (url.searchParams.get("token") !== token) return new Response("Unauthorized: bad token\n", { status: 401 });
				const id = sessions.get(url.searchParams.get("session")).id;
				return srv.upgrade(req, { data: { id, active: false } }) ? undefined : new Response("Expected a WebSocket upgrade\n", { status: 400 });
			}
			if (url.pathname === "/read-image") {
				// Preview of an image file an agent read; only paths recorded from read tool calls are served.
				if (url.searchParams.get("token") !== token || req.method !== "GET") return new Response("Unauthorized\n", { status: 401 });
				const img = sessions.get(url.searchParams.get("session")).session.readImage(url.searchParams.get("path") ?? "");
				const f = img && Bun.file(img.path);
				if (!img || !f || !(await f.exists())) return new Response("Not found\n", { status: 404 });
				return new Response(f, { headers: { "Content-Type": img.mimeType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
			}
			if (url.pathname === "/event-image") {
				// An image of the replayed history, by the content key the replay gave; immutable, so cacheable for good.
				if (url.searchParams.get("token") !== token || req.method !== "GET") return new Response("Unauthorized\n", { status: 401 });
				// A ref is a content key behind the token, so it names no session: whichever has it serves it (from memory,
				// else from a saved-image store, which sessions usually share), and the browser caches it once for all.
				const img = findEventImage(sessions.all().map((s) => s.session), url.searchParams.get("ref") ?? "");
				if (!img || !(IMAGE_TYPES as readonly string[]).includes(img.mimeType)) return new Response("Not found\n", { status: 404 });
				return new Response(img.bytes, { headers: { "Content-Type": img.mimeType, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
			}
			const file = webFile(url.pathname);
			if (!file || req.method !== "GET") return new Response("Not found\n", { status: 404 });
			// The compiled executable serves its embedded copy; nothing else in it is reachable by name.
			const path = compiled ? compiled.web[file] : webDir && `${webDir}/${file}`;
			const body = path ? Bun.file(path) : undefined;
			const headers = {
				"Content-Security-Policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://${host}${remoteHost !== undefined ? ` wss://${remoteAuthority(srv.port!)}` : ""}; frame-ancestors 'none'`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			};
			if (!body || !(await body.exists())) {
				if (file !== "index.html") return new Response("Not found\n", { status: 404 });
				return new Response("The web UI is not built (or no webDir was given). Build it, then reload.\n", {
					status: 500,
					headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
				});
			}
			if (file === "index.html" && appName) {
				// The page reads its base title from <title> and the heading; the name is injected once, here.
				const html = (await body.text()).replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(appName)}</title>`).replace(/<h1>[^<]*<\/h1>/, `<h1>${escapeHtml(appName)}</h1>`);
				return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
			}
			if (file === "manifest.webmanifest") {
				let text = await body.text();
				if (appName) {
					try {
						text = JSON.stringify({ ...JSON.parse(text), name: appName, short_name: appName });
					} catch {
						// served as is
					}
				}
				return new Response(text, { headers: { ...headers, "Content-Type": "application/manifest+json" } });
			}
			if (file === "sw.js") return new Response(body, { headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" } });
			return new Response(body, { headers });
		},
		websocket: {
			data: {} as WsData,
			maxPayloadLength: MAX_MESSAGE_BYTES,
			open(ws) {
				// The session may have closed between upgrade and open: fall back to the first one.
				const { id, session } = sessions.get(ws.data.id);
				ws.data.id = id;
				sockets.add(ws);
				ws.send(JSON.stringify({ type: "replay", events: replayEvents(session, session.history()) }));
				ws.send(JSON.stringify({ type: "state", state: session.snapshot() }));
				ws.send(sessionsMsg());
				if (version) ws.send(JSON.stringify({ type: "version", version, boot }));
				if (onRestart) ws.send(restartableMsg());
				const sm = settingsMsg();
				if (sm) ws.send(sm);
				const fm = feedbackMsg();
				if (fm) ws.send(fm);
				if (remoteLive) ws.send(remoteMsg());
				if (updater) ws.send(JSON.stringify({ type: "update", status: updater.get() }));
				onConnect?.((msg) => ws.send(JSON.stringify(msg)), { sessionId: id, session });
				ws.subscribe(topic(id));
				ws.subscribe(GLOBAL_TOPIC);
				if (!connected) {
					connected = true;
					onFirstConnect?.();
				}
				// Async so it never delays the sends above; a read failure just means no notice.
				if (indexPath) {
					void Bun.file(indexPath).text().then((now) => {
						if (startupIndex === undefined) startupIndex = now;
						else if (now !== startupIndex && ws.readyState === 1) ws.send(JSON.stringify({ type: "outdated" }));
					}, () => {});
				}
			},
			close(ws) {
				sockets.delete(ws);
				for (const [cwd, r] of responders) if (r === ws) responders.delete(cwd);
			},
			message(ws, raw) {
				const send = (msg: unknown) => ws.send(JSON.stringify(msg));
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
				handle(handleCtx, ws, m, reply, reqId).catch((e) => send(rejected(e, reqId)));
			},
		},
	});

	const publishSettings = () => {
		const sm = settingsMsg();
		if (sm) server.publish(GLOBAL_TOPIC, sm);
	};
	// One restart at a time: set from the request until onRestart rejects (so a failed build can be retried); a
	// successful one keeps it set, since the process is about to go. `stopped`: stop() cancels a pending restart.
	let restarting = false;
	let stopped = false;
	let restartTimer: ReturnType<typeof setTimeout> | undefined;
	/** Handles { type: "restart" } with onRestart: replies { type: "restarted" }, then restarts ~100 ms later. Refused
	 *  while the updater is installing an update. */
	const requestRestart = onRestart && (async (reply: (msg: unknown) => void) => {
		if (updater?.installing) return reply({ type: "restarted", error: "An update is being installed." });
		if (restarting) return reply({ type: "restarted", error: "Already restarting." });
		restarting = true;
		let restart: () => unknown;
		try {
			restart = await onRestart();
		} catch (e) {
			restarting = false;
			return reply({ type: "restarted", error: (e instanceof Error ? e.message || e.name : String(e)) || "Restart failed." });
		}
		if (stopped) return;
		// An install that began while onRestart ran would be cut short by relaunching the old executable.
		if (updater?.installing) {
			restarting = false;
			return reply({ type: "restarted", error: "An update is being installed." });
		}
		reply({ type: "restarted" });
		restartTimer = setTimeout(async () => {
			try {
				await restart();
			} catch (e) {
				console.error(e);
			}
		}, 100);
	});
	/** { type: "restartable" }: whether the page offers /restart (not while an update installs) and the downloaded version
	 *  a restart switches to. */
	const restartableState = () => ({ available: (canRestart?.() ?? true) && !updater?.installing, version: updater?.get().downloaded });
	const restartableMsg = () => JSON.stringify({ type: "restartable", boot, ...restartableState() });
	let lastRestartable = restartableMsg();
	/** Handles { type: "checkUpdate" }: refused once a restart is under way, like installUpdate. */
	const checkUpdate = updater && (() => {
		if (restarting) throw new Error("Already restarting.");
		return updater.check();
	});
	/** Handles { type: "installUpdate" }: refused once a restart is under way, which would relaunch mid-install. */
	const installUpdate = updater && (() => {
		if (restarting) throw new Error("Already restarting.");
		return updater.install();
	});
	/** The page's address for a session in a notification: only while `tailscale serve` serves it (a dead link would
	 *  only leak the token). */
	const clickUrl = (id?: string) => {
		const u = remoteLive ? remoteUrl() : undefined;
		return u && (id ? `${u}&session=${encodeURIComponent(id)}` : u);
	};
	const handleCtx: HandleContext = { sessions, terminals, responders, settings, clickUrl, appName: appName ?? "Ouroboros", feedback, workspacePrefs, onMessage, onEnableRemote, onDisableRemote, requestRestart, installUpdate, checkUpdate };
	/** Publishes a phone notification (ntfy) for events the page would notify about (notify.ts), unless a page is active. */
	const notifyPhone = (id: string, session: Session, e: SessionEvent) => {
		try {
			const cfg = settings?.get();
			if (!cfg?.ntfyUrl || anyActive()) return;
			const n = eventNotification(e, e.type === "turn-end" && !!session.snapshot().loop);
			if (!n) return;
			const task = notificationTask(session.title ?? session.lastTask);
			const failed = e.type === "turn-end" ? !(e.stopReason === "end_turn" || e.stopReason === "success") : e.type === "loop-end" && e.stopped === "error";
			const click = clickUrl(id);
			void publishNtfy(
				{ url: cfg.ntfyUrl, token: cfg.ntfyToken },
				{ title: n.title, message: task ? `${task}\n${n.detail}` : n.detail, priority: n.urgent ? 4 : 3, ...(click && { click }), tags: [n.urgent ? "warning" : failed ? "x" : "white_check_mark"] },
			).catch(() => {});
		} catch {
			// a notification must never break the session
		}
	};
	/** Per-session event forwarding, set up for every session as it is added. */
	const attached = new Map<string, () => void>();
	const attach = (id: string) => {
		const { session } = sessions.get(id);
		const offs = [session.subscribe((e) => server.publish(topic(id), JSON.stringify(replayEvent(session, e)))), session.subscribeBtw((e) => server.publish(topic(id), JSON.stringify(e)))];
		if (settings) offs.push(session.subscribe((e) => notifyPhone(id, session, e)));
		session.startUsagePolling();
		attached.set(id, () => {
			for (const off of offs) off();
			session.stopUsagePolling();
		});
	};
	for (const { id } of sessions.all()) attach(id);
	const unsubs = [
		sessions.subscribe((e) => {
			if (e.type === "added") attach(e.id);
			if (e.type === "removed") {
				attached.get(e.id)?.();
				attached.delete(e.id);
				// Sessions in one directory share a terminal: it ends with the last of them.
				if (!sessions.all().some((s) => s.session.cwd === e.cwd)) {
					terminals.dispose(e.cwd);
					responders.delete(e.cwd);
				}
			}
			server.publish(GLOBAL_TOPIC, sessionsMsg());
		}),
		settings?.subscribe(publishSettings),
		wakeLock?.subscribe(publishSettings),
		updater?.subscribe((status) => {
			server.publish(GLOBAL_TOPIC, JSON.stringify({ type: "update", status }));
			if (!onRestart) return;
			const msg = restartableMsg();
			if (msg === lastRestartable) return;
			lastRestartable = msg;
			server.publish(GLOBAL_TOPIC, msg);
		}),
		remoteControl?.subscribe((e) => {
			if (e.type === "starting") remoteHost = checkRemoteHost(e.hostname);
			else {
				remoteLive = e.live && remoteHost !== undefined;
				server.publish(GLOBAL_TOPIC, remoteMsg());
			}
		}),
		feedback?.subscribe(() => {
			const fm = feedbackMsg();
			if (fm) server.publish(GLOBAL_TOPIC, fm);
		}),
	];
	return {
		port: server.port!,
		host,
		token,
		url: `http://${host}:${server.port}/?token=${token}`,
		/** The page through the HTTPS reverse proxy, when `remote` is set. */
		get remoteUrl() {
			return remoteUrl();
		},
		/** Accepts the proxy's HTTPS name from now on (Host check, CSP, remoteUrl), as the `remote` option does. */
		enableRemote(hostname: string) {
			remoteHost = checkRemoteHost(hostname);
		},
		/** Tells every page whether the proxy serves remoteUrl now ({ type: "remote", url } or without url). */
		setRemoteLive(live: boolean) {
			remoteLive = live && remoteHost !== undefined;
			server.publish(GLOBAL_TOPIC, remoteMsg());
		},
		/** Sends a message to every connected client, whatever session it shows. */
		publish<Message extends { type: string }>(msg: Message) {
			server.publish(GLOBAL_TOPIC, JSON.stringify(msg));
		},
		stop() {
			stopped = true;
			clearTimeout(restartTimer);
			for (const u of unsubs) u?.();
			for (const off of attached.values()) off();
			attached.clear();
			terminals.disposeAll();
			server.stop(true);
		},
	};
}

/** msg with the request id added, when there is one and msg is an object without its own `id`. */
const withId = (msg: unknown, id: string | undefined) =>
	id !== undefined && msg && typeof msg === "object" && !Array.isArray(msg) && !("id" in msg) ? { ...msg, id } : msg;

/** A `rejected` message for an error, echoing the request id when there is one. */
const rejected = (e: unknown, id?: string) => ({ type: "rejected", message: e instanceof Error ? e.message : String(e), ...(id !== undefined && { id }) });

/** "/new <prompt>" and "/fork <prompt>": the new session's first message, a loop task when the client's Loop switch is on. */
const firstMessage = (s: Session, m: { prompt?: string; loop?: boolean }) =>
	m.prompt ? (m.loop ? s.startLoop(m.prompt) : s.chat(s.primary, m.prompt)) : undefined;

/** What the message handler needs from the server: set up once per server. `appName` is the name to show, never blank. */
interface HandleContext {
	sessions: SessionManager;
	terminals: TerminalManager;
	responders: Map<string, Bun.ServerWebSocket<WsData>>;
	settings: SettingsStore | undefined;
	clickUrl: () => string | undefined;
	appName: string;
	feedback: FeedbackStore | undefined;
	workspacePrefs: WorkspacePrefsStore | undefined;
	onMessage: ServerOptions<never>["onMessage"];
	onEnableRemote: (() => Promise<string>) | undefined;
	onDisableRemote: (() => Promise<void>) | undefined;
	requestRestart: ((reply: (msg: unknown) => void) => Promise<void>) | undefined;
	installUpdate: (() => Promise<void>) | undefined;
	checkUpdate: (() => Promise<void>) | undefined;
}

/** `ws`: the client's socket, which terminal messages subscribe to the session's terminal output. */
async function handle(ctx: HandleContext, ws: Bun.ServerWebSocket<WsData>, m: ClientMessage, reply: (msg: unknown) => void, reqId: string | undefined): Promise<void> {
	const { sessions, terminals, responders, settings, clickUrl, appName, feedback, workspacePrefs, onMessage, onEnableRemote, onDisableRemote, requestRestart, installUpdate, checkUpdate } = ctx;
	if (!m || typeof m !== "object") throw new Error("Expected a JSON object message.");
	const id = ws.data.id;
	if (m.type === "active") {
		ws.data.active = m.active === true;
		return;
	}
	if (m.type === "ntfyTest") {
		if (!settings) throw new Error("Settings are not available.");
		const saved = settings.get();
		try {
			// The fields as typed, when given: the test must not depend on whether saving them has gone through yet.
			const ntfyUrl = m.url === undefined ? saved.ntfyUrl : parseNtfyUrl(m.url);
			const ntfyToken = m.token === undefined ? saved.ntfyToken : parseNtfyToken(m.token);
			if (!ntfyUrl) return reply({ type: "ntfyTested", error: "Set an ntfy topic URL first." });
			const click = clickUrl();
			await publishNtfy({ url: ntfyUrl, token: ntfyToken }, { title: `${appName} test`, message: `Notifications from ${appName} will arrive here.`, ...(click && { click }) });
			return reply({ type: "ntfyTested" });
		} catch (e) {
			return reply({ type: "ntfyTested", error: (e as Error).message });
		}
	}
	if (m.type === "newSession") {
		if (m.cwd !== undefined && typeof m.cwd !== "string") throw new Error("cwd must be a string.");
		if (m.prompt !== undefined && typeof m.prompt !== "string") throw new Error("prompt must be a string.");
		const { id: newId, session: s } = sessions.create(m.cwd);
		reply({ type: "sessionCreated", id: newId });
		return firstMessage(s, m);
	}
	if (m.type === "listDirs") {
		if (m.path !== undefined && typeof m.path !== "string") throw new Error("path must be a string.");
		return reply({ type: "dirs", ...sessions.dirs(m.path) });
	}
	if (m.type === "deleteFeedback") {
		if (!feedback) throw new Error("This server keeps no feedback.");
		if (typeof m.feedbackId !== "string" || !feedback.remove(m.feedbackId)) throw new Error("No such feedback entry.");
		return;
	}
	if (m.type === "dismissFeedback") {
		if (!feedback) throw new Error("This server keeps no feedback.");
		if (typeof m.feedbackId !== "string" || typeof m.dismissed !== "boolean" || !feedback.setDismissed(m.feedbackId, m.dismissed)) throw new Error("No such feedback entry.");
		return;
	}
	if (m.type === "closeSession") {
		await sessions.close(String(m.id));
		return;
	}
	const entry = sessions.get(id);
	if (entry.id !== id) throw new Error("This session was closed; reload the page.");
	const session = entry.session;
	switch (m.type) {
		case "forkSession": {
			if (m.prompt !== undefined && typeof m.prompt !== "string") throw new Error("prompt must be a string.");
			const { id: newId, session: s, note } = await sessions.fork(id);
			reply({ type: "sessionCreated", id: newId, ...(note && { note }) });
			return firstMessage(s, m);
		}
		case "chat":
			return session.chat(m.role, String(m.text ?? ""), m.images, {
				...(typeof m.spec === "string" && m.spec.trim() && { spec: m.spec }),
				...(m.effort !== undefined && { effort: m.effort }),
				...(m.research === true && { research: true }),
				...(m.hidden === true && { hidden: true }),
			}, m.files);
		case "steer":
			return session.steer(m.role, String(m.text ?? ""), m.images, m.to, undefined, m.files);
		case "after":
			return session.after(m.role, String(m.text ?? ""), m.images, m.files, { hidden: m.hidden === true });
		case "sendNow":
			return session.sendNow(m.role);
		case "edit":
			return session.edit(m.role, String(m.mid ?? ""), String(m.text ?? ""), editDrop(m.drop));
		case "cancelSteer":
			return session.cancelSteer(m.role, String(m.id ?? ""));
		case "loop":
			return typeof m.review === "string" ? session.startReview(m.review) : session.startLoop(m.task, m.images, m.files);
		case "stop":
			return session.stop();
		case "handOver":
			return session.handOver();
		case "stopTask":
			return session.stopTask(m.role, String(m.taskId ?? ""), typeof m.message === "string" ? m.message : undefined);
		case "continueLoop":
			return session.continueLoop();
		case "continueTurn":
			return session.continueTurn(m.role);
		case "setModel":
			return session.setModel(m.role, String(m.spec ?? ""));
		case "setEffort":
			return session.setEffort(m.role, m.effort);
		case "setRounds":
			return session.setRounds(Number(m.rounds));
		case "setFinish":
			return session.setFinish(m.finish);
		case "rename":
			if (typeof m.title !== "string") throw new Error("rename needs a string `title`.");
			return session.rename(m.title);
		case "setYolo":
			if (typeof m.on !== "boolean") throw new Error("setYolo needs a boolean `on`.");
			return session.setYolo(m.on);
		case "setResearch":
			if (typeof m.on !== "boolean") throw new Error("setResearch needs a boolean `on`.");
			return session.setResearch(m.on);
		case "setImplementer":
			return session.setImplementer({ model: m.model, effort: m.effort });
		case "listModels":
			return reply({ type: "models", models: await session.listModels() });
		case "permission":
			return session.answerPermission(String(m.id), m.allow === true);
		case "setSettings":
			if (!settings) throw new Error("Settings are not available.");
			settings.update(m.settings);
			// The Loop switch also becomes the session's directory's starting value for later launches.
			workspacePrefs?.update(session.cwd, { loopEnabled: m.settings?.loopEnabled });
			return;
		case "btw":
			return session.btw(m.role, String(m.text ?? ""));
		case "btwStop":
			return session.btwStop(m.role);
		case "btwClose":
			return session.btwClose(m.role);
		case "enableRemote":
			if (!onEnableRemote) throw new Error("Remote control is not available.");
			try {
				return reply({ type: "remoteEnabled", url: await onEnableRemote() });
			} catch (e) {
				return reply({ type: "remoteEnabled", error: (e as Error).message });
			}
		case "disableRemote":
			if (!onDisableRemote) throw new Error("Remote control is not available.");
			try {
				await onDisableRemote();
				return reply({ type: "remoteDisabled" });
			} catch (e) {
				return reply({ type: "remoteDisabled", error: (e as Error).message });
			}
		case "resolveOutstanding":
			if (typeof m.id !== "string" || typeof m.answered !== "boolean") throw new Error("Bad request.");
			return session.resolveOutstanding(m.role, m.id, m.answered);
		case "question":
			return session.answerQuestion(String(m.id), parseAnswers(m.answers));
		// The terminal cases stay synchronous, so a termKill or termRestart and the termOpen or termInput right after it run in order.
		// The terminal belongs to the working directory, shared by every session in it.
		case "termOpen": {
			const scrollback = terminals.open(session.cwd, m.cols, m.rows);
			ws.subscribe(termTopic(session.cwd));
			responders.set(session.cwd, ws);
			return reply({ type: "termData", data: scrollback, reset: true });
		}
		case "termRestart": {
			terminals.restart(session.cwd, m.cols, m.rows);
			ws.subscribe(termTopic(session.cwd));
			responders.set(session.cwd, ws);
			// ws.publish skips the sender, who gets the reset as the reply: once each.
			const reset = { type: "termData", data: "", reset: true };
			ws.publish(termTopic(session.cwd), JSON.stringify(reset));
			return reply(reset);
		}
		case "termDetach":
			if (responders.get(session.cwd) === ws) responders.delete(session.cwd);
			return void ws.unsubscribe(termTopic(session.cwd));
		case "termInput": {
			const r = responders.get(session.cwd);
			if (r && r !== ws && typeof m.data === "string" && isTerminalReply(m.data)) return;
			terminals.input(session.cwd, m.data);
			// Real input, or a reply while no one else answers: this socket answers from now on (if it shows the terminal).
			if (ws.isSubscribed(termTopic(session.cwd))) responders.set(session.cwd, ws);
			return;
		}
		case "termResize":
			return terminals.resize(session.cwd, m.cols, m.rows);
		case "termKill":
			return terminals.kill(session.cwd);
		case "restart":
			if (requestRestart) return requestRestart(reply);
		// Without onRestart, onMessage may still handle it.
		// falls through
		default: {
			const type = (m as { type?: unknown }).type;
			if (checkUpdate && type === "checkUpdate") return checkUpdate();
			if (installUpdate && type === "installUpdate") return installUpdate();
			if (typeof type === "string" && onMessage && (await onMessage(m as never, {
						sessionId: id,
						session,
						id: reqId,
						reply,
					}))) return;
			throw new Error(`Unknown message type "${String(type)}".`);
		}
	}
}

/** Client-sent question answers, checked for shape; undefined (dismiss) when absent. */
function parseAnswers(v: unknown): QuestionAnswer[] | undefined {
	if (v === undefined || v === null) return undefined;
	if (!Array.isArray(v)) throw new Error("Answers must be a list.");
	return v.map((a) => {
		const o = (a ?? {}) as Record<string, unknown>;
		if (!Array.isArray(o.selected) || !o.selected.every((x) => typeof x === "string")) throw new Error("Each answer needs a list of selected options.");
		if (o.other !== undefined && typeof o.other !== "string") throw new Error("An answer's description must be text.");
		return { selected: o.selected as string[], ...(typeof o.other === "string" && { other: o.other }) };
	});
}

const ADJECTIVES = ["brave", "calm", "clever", "eager", "fancy", "gentle", "happy", "jolly", "kind", "lively", "lucky", "merry", "nimble", "proud", "quiet", "rapid", "shiny", "silly", "swift", "witty"];
const NOUNS = ["otter", "badger", "falcon", "fox", "heron", "koala", "lemur", "lynx", "marten", "moose", "newt", "owl", "panda", "puffin", "raven", "seal", "tiger", "walrus", "wombat", "yak"];

/** Where a launch serves its page: `http://<host>:<port>/?token=<token>`. Saved so --resume reopens the same URL. */
export interface ServerAddress {
	host: string;
	port: number;
	token: string;
}

const isLocalHost = (host: string) => /^[a-z0-9-]+\.localhost$/.test(host);
export const isValidPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65535;

/** A usable saved address: one startServer accepts. */
export function isServerAddress(x: unknown): x is ServerAddress {
	const a = x as ServerAddress;
	return !!a && typeof a === "object" && typeof a.host === "string" && isLocalHost(a.host) && isValidPort(a.port) && typeof a.token === "string" && !!a.token;
}

const pick = (words: string[]) => words[crypto.getRandomValues(new Uint32Array(1))[0]! % words.length];

/** A fresh readable `<adjective>-<noun>-<n>.localhost` name; browsers and Bun resolve *.localhost to loopback. */
export function randomLocalhost() {
	const n = crypto.getRandomValues(new Uint32Array(1))[0]! % 1000;
	return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${n}.localhost`;
}
