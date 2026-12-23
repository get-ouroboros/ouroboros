// HTTP + WebSocket server for the web UI, bound to 127.0.0.1; optionally also reached through a local HTTPS reverse proxy.
// This is the transport: it checks every request (Host, Origin, token or `authenticate`), serves the page, the image
// and extension routes (a route an extension marks public skips the token and `authenticate`) and upgrades /ws, and adapts each socket to the application layer (app.ts), which does
// everything a connected client does.

import { readFileSync } from "node:fs";
import { compiled, type FeedbackStore, type Principal, type SessionManager, type Session, type SettingsStore } from "@get-ouroboros/ouroboros-core";
import type { WakeLock } from "./wakelock.ts";
import type { RemoteControl } from "./tailscale.ts";
import type { Updater } from "./update.ts";
import type { NotificationText } from "@get-ouroboros/ouroboros-protocol/notification";
import { type HostLink, IMAGE_TYPES, MAX_ATTACHMENTS_BYTES, MAX_FILES, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_UPLOAD_MB } from "@get-ouroboros/ouroboros-protocol/types";
import { webFileBody } from "./webcompress.ts";
import { createApp, type App } from "./app.ts";
import type { AppClient, MessageContext } from "./client.ts";
import type { AppExtensionHandlers, ExtensionClient, ExtensionHost } from "./extensions.ts";

export type { ExtensionClient, ExtensionHost, MessageContext };



/** Largest WebSocket message: a full set of base64 images and files plus text. Fixed at startup, so files are counted at
 *  the largest allowed `maxUploadMB`; the actual (smaller) limit is enforced per message in core. */
export const MAX_MESSAGE_BYTES = Math.ceil(((MAX_IMAGES * MAX_IMAGE_BYTES + MAX_FILES * MAX_UPLOAD_MB * 1024 * 1024) * 4) / 3) + 1024 * 1024;

/** The largest WebSocket message with `maxFileBytes`: the attachments as base64, plus 16 MiB for text (Chrome's string
 *  has at most about 5.4M characters left beside them, up to 3 UTF-8 bytes each). The page refuses a message whose
 *  attachments total over MAX_ATTACHMENTS_BYTES, so it never reaches this; it bounds what one client can make the server
 *  buffer, and is lower than the default cap. */
export const MAX_OVERRIDE_MESSAGE_BYTES = Math.ceil((MAX_ATTACHMENTS_BYTES * 4) / 3) + 16 * 1024 * 1024;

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
	/** Full app version shown in the sidebar after `appName`, e.g. "37e8d64 (dev)". Without it the sidebar shows
	 *  Ouroboros' package version, or just `appName` when that is set. */
	version?: string;
	/** 0 picks a free port (tests). */
	port: number;
	/** The `<label>.localhost` name the page is reached at; a fresh random one per launch by default. */
	host?: string;
	token?: string;
	/** Multi-user: identifies who a request is from, used INSTEAD of the `token` query check on /ws, /read-image and
	 *  /event-image (the Host and Origin checks stay). Resolving to undefined rejects the request with 401. The returned
	 *  user id (the principal) sees only the sessions it owns (see SessionManager's `owner`), its own settings and feedback
	 *  (`settingsFor`, `feedbackFor`), and gets per-user messages on its own topic. Without it, every client sees everything. */
	authenticate?: (req: Request) => Principal | undefined | Promise<Principal | undefined>;
	/** With `authenticate`: called when a user connects and owns no session yet, to open their first one (e.g.
	 *  `sessions.create(path, principal)`). If they still have none, the server creates a default one for them (and
	 *  answers 403 when sessions can't be created). Concurrent connects of one user run it once. */
	onFirstSession?: (principal: Principal) => void | Promise<void>;
	/** With `authenticate`: the settings store of a user, used instead of `settings` for their connections. Each store is
	 *  followed once; its changes go to that user's topic. When set together with `authenticate`, changes of the shared
	 *  `settings` are no longer broadcast to everyone. */
	settingsFor?: (principal: Principal) => SettingsStore;
	/** With `authenticate`: the feedback store of a user, used instead of `feedback` for their connections. Like
	 *  `settingsFor`. */
	feedbackFor?: (principal: Principal) => FeedbackStore;
	/** With `authenticate`: whether a user's connections get the feedback list (and so the page's Feedback panel).
	 *  Evaluated once per connection (a role change applies from the next connect). False: no `{type:"feedback"}`
	 *  message on connect nor on later changes, and their `deleteFeedback`/`dismissFeedback` are refused; storage is
	 *  unaffected (`feedbackFor` / the backend's `onFeedback` still store their reports). Default: everyone sees it.
	 *  A throw counts as hidden (logged). Clients with no principal (no `authenticate`) always see it. */
	feedbackVisible?: (principal: Principal) => boolean;
	/** Called once, when the first WebSocket client connects. */
	onFirstConnect?: () => void;
	/** Global settings, and the wake lock they drive; the page can view and change them. */
	settings?: SettingsStore;
	wakeLock?: WakeLock;
	/** Feedback agents filed about the harness; the page lists it. */
	feedback?: FeedbackStore;
	/** Directory of the built web UI (index.html and assets/), e.g. `webDir` from @get-ouroboros/ouroboros-web. Unused when compiled. */
	webDir?: string;
	/** Product name shown as the page title (default "Ouroboros"). */
	appName?: string;
	/**
	 * The wording of phone (ntfy) notifications; default `eventNotification` from
	 * "@get-ouroboros/ouroboros-protocol". Return undefined for no notification; `kind` of the result still sets the
	 * priority and tags. Give the page the same function (`setNotificationText` from
	 * "@get-ouroboros/ouroboros-web/extend") so both say the same thing. A throw sends nothing.
	 */
	notification?: NotificationText;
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
	onConnect?: (send: (msg: unknown) => void, ctx: { sessionId: string; session: Session; principal?: Principal }) => void;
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
	/** For a server that many users share (an embedding gateway): switches every host-wide control off, whatever the other
	 *  options say, so the embedder needs no denylist of its own. Off: restart (`onRestart`, `canRestart`; `restart` is
	 *  refused), self-update (`updater`; no `update` messages, `checkUpdate`/`installUpdate` refused), remote access
	 *  (`remote`, `remoteControl`, `onEnableRemote`, `onDisableRemote`; no `remote` message, `enableRemote`/`disableRemote`
	 *  refused), host settings (`settings`, `settingsFor`, `wakeLock`; no `settings` message, `setSettings`/`ntfyTest`
	 *  refused, no phone notifications), folder workspaces (`listDirs` and `newSession` with a `cwd` refused; `newSession`
	 *  without one is fine), `setYolo`, and extensions whose handlers say `hostWide: true` (e.g. the terminal), which are
	 *  stopped and dropped. A refused message gets a `rejected` reply and never reaches `onMessage` or an extension.
	 *  Default false. */
	hosted?: boolean;
	/** Called for every client message after it was parsed and its `id` checked, before the `hosted` check, the server's
	 *  own handling, the extensions and `onMessage`. `ctx.principal` is what `authenticate` returned; `ctx.sessionId` is
	 *  the session the client shows. Return `undefined` or `true` to let the message through unchanged; an object with a
	 *  string `type` to let that message through instead (a rewrite, e.g. `chat` without `spec`/`effort`; replies still
	 *  carry the original request id); `false` to refuse it (`rejected`: "Not allowed."). A throw or rejection refuses it
	 *  with the error's message. May be async: a socket's messages are authorized one after another and reach the handling
	 *  in arrival order, but a slow handler never delays later messages. Without it, messages are handled as they come. */
	authorizeMessage?: (msg: { type: string; [key: string]: unknown }, ctx: { principal?: Principal; sessionId: string }) => unknown | Promise<unknown>;
	/** Links to the embedding gateway's own pages (e.g. "Admin", "Sign out"), shown in the page's sidebar. Called once for
	 *  every connecting client with what `authenticate` returned (undefined without it); the result goes to that client
	 *  only, as a `links` message, so each user can get their own. May be async (sent once it resolves, if the socket is
	 *  still open). Always sent when the option is set, even as `[]`, so a client drops stale links after a reconnect; not
	 *  sent at all without it. An entry needs a non-empty `label` and a same-origin path `href` (starts with `/`, not `//`
	 *  or `/\\`, no whitespace or control characters); `method: "post"` makes it a form POST, anything else is a plain
	 *  link. Invalid entries are dropped. A throw or rejection is logged and nothing is sent. */
	links?: (principal: Principal | undefined) => HostLink[] | Promise<HostLink[]>;
	/** Overrides the largest non-image file a chat message may carry, in bytes; `Infinity` means no limit. Called once for
	 *  every connecting client with what `authenticate` returned (undefined without it); a change applies from the next
	 *  connect. The result goes to that client only, as an `uploadLimit` message, and wins over the `maxUploadMB` setting.
	 *  It works with `hosted` too. The server only tells the page: sessions enforce the limit, so give them the same
	 *  function (`maxFileBytes` in SessionOptions, e.g. `maxFileBytes: () => limit(owner)` in a SessionManager's builder).
	 *  The attachments of one message can total at most MAX_ATTACHMENTS_BYTES even with no limit, and the WebSocket's
	 *  message cap becomes MAX_OVERRIDE_MESSAGE_BYTES. Images keep MAX_IMAGE_BYTES. A throw, or a result that is not a
	 *  number of 0 or more, is logged and nothing is sent, so the page keeps its setting or default. Without the option
	 *  none is sent. */
	maxFileBytes?: (principal: Principal | undefined) => number;
	/** Extensions to add to the server (e.g. the terminal): each is called once, now, and handles the client messages the
	 *  server doesn't know. */
	extensions?: ServerExtension[];
	/** The page's own Content-Security-Policy (index.html, its assets and the other files of the web UI): gets the default
	 *  policy's directives (a fresh copy per response; `connect-src` names this server's WebSocket origins) and returns
	 *  the directives to send, e.g. `(d) => ({ ...d, "script-src": [...d["script-src"]!, "'wasm-unsafe-eval'"] })` to let
	 *  the page compile WebAssembly. A directive with no sources is sent bare (e.g. `upgrade-insecure-requests`). Names
	 *  and sources containing whitespace, `;` or `,` throw (500). Not applied to /read-image, /event-image or extension
	 *  routes, which set their own. */
	contentSecurityPolicy?: (directives: CspDirectives) => CspDirectives;
	/** The headers of the web UI's responses (index.html, its assets and the other files, and the "not built" error):
	 *  gets the default headers (a fresh object per response: Content-Security-Policy, already run through
	 *  `contentSecurityPolicy`, Cache-Control, X-Content-Type-Options and, where the server sets one, Content-Type) and
	 *  the web file's name (`index.html`, `assets/x.js`, `sw.js`, ...), and returns the headers to send, e.g.
	 *  `(h) => ({ ...h, "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" })`
	 *  to make the page cross-origin isolated. Leave a header out of the result to remove it. A throw or an invalid
	 *  header name or value answers a generic 500. Content-encodable files (.wasm, .js, .css, .html, .json, .svg, ...) are
	 *  sent brotli or gzip compressed per Accept-Encoding (a precompressed `x.br` / `x.gz` sibling, else compressed once
	 *  and cached), with `Vary: Accept-Encoding`; those two headers are applied after this function, which cannot
	 *  drop them. Default `Cache-Control` is `no-store`, but `public, max-age=31536000, immutable` for hashed
	 *  `assets/name-<hash>.ext` files. Not applied to /read-image, /event-image, extension routes or 404s. */
	pageHeaders?: (headers: Record<string, string>, file: string) => Record<string, string>;
}

/** A Content-Security-Policy as directive name -> sources, e.g. { "img-src": ["'self'", "data:"] }. */
export type CspDirectives = Record<string, string[]>;

/** The default policy of the page: `connect-src` names the WebSocket origins it is served on. */
function defaultPageCsp(wsOrigins: string[]): CspDirectives {
	return {
		"default-src": ["'self'"],
		"script-src": ["'self'"],
		"style-src": ["'self'", "'unsafe-inline'"],
		"img-src": ["'self'", "data:", "blob:"],
		"connect-src": ["'self'", ...wsOrigins],
		"frame-ancestors": ["'none'"],
	};
}

const CSP_TOKEN = /^[^\s;,]+$/;
/** A policy's header value; throws on a name or source that would break out of its directive. */
export function formatCsp(directives: CspDirectives): string {
	return Object.entries(directives)
		.map(([name, sources]) => {
			for (const t of [name, ...sources]) if (!CSP_TOKEN.test(t)) throw new Error(`Invalid Content-Security-Policy token "${t}".`);
			return [name, ...sources].join(" ");
		})
		.join("; ");
}

/** An extension of the server: called once by startServer with the host, returns its handlers. */
export type ServerExtension = (host: ExtensionHost) => ExtensionHandlers;

/** What an extension reacts to; all optional. The message, connection and lifecycle hooks are those of the
 *  application layer (see AppExtensionHandlers); `name` and `onRequest` add the extension's HTTP route. */
export interface ExtensionHandlers extends AppExtensionHandlers {
	/** The extension's URL namespace: a single path segment (letters, digits and `-`, starting with a letter or digit).
	 *  Required when `onRequest` is set; `startServer` throws when it is invalid, missing, or used by another extension
	 *  that has `onRequest`. */
	name?: string;
	/** Serves HTTP requests to `/ext/<name>` and `/ext/<name>/...` (any method), and to `/t/<token>/ext/<name>` and
	 *  `/t/<token>/ext/<name>/...`, for a client that builds URLs by appending a path to a fixed base and so can't add
	 *  `?token=`. It runs after the Host check and after
	 *  the request is identified, like `/read-image`: without `authenticate` the `token` query parameter or the token
	 *  in the path must match (the path token is ignored with `authenticate`, which decides alone), else
	 *  the request gets 401 and never reaches this (nor does a request whose Origin header is another origin: 403); `client.principal` is what `authenticate` returned. Returning undefined
	 *  answers 404; a throw (or rejection) answers 500 with a generic body. Under `/ext/`, a name no extension has is 404, and so is any other path under `/t/<token>/`.
	 *  `url` always has the `/t/<token>` prefix stripped (its pathname is `/ext/<name>/...`, the query is unchanged); `req.url` still has it.
	 *  The token in a path ends up in logs like the query one does.
	 *  The response is yours as is: the page's Content-Security-Policy is not added, so set your own headers (for example
	 *  `X-Content-Type-Options: nosniff` and a Content-Type). */
	onRequest?(req: Request, url: URL, client: { principal?: Principal }): Response | undefined | Promise<Response | undefined>;
	/** Marks routes of this extension that check their own credential (an unguessable secret in the path, say), for a
	 *  client that can't send the token or a session cookie. Only meaningful together with `onRequest`. It runs after the
	 *  name lookup and the Origin check (a cross-origin request is still 403), with the `url` that `onRequest` would get.
	 *  When it returns exactly `true`, the request skips the token and `authenticate` whatever it carries, and `onRequest`
	 *  gets `client.principal` undefined: the server checks nothing about who sent it, so the route must check its own
	 *  credential. A throw or any other result means the route isn't public and the usual identification applies. */
	publicRoutes?(url: URL): boolean;
}

/** Per-socket data: the session asked for, the user, and the client object handed to the application layer. */
interface WsData {
	id: string;
	principal?: Principal;
	client?: AppClient;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Marks the page as served by a server that authenticates: a meta tag in <head>, else after the doctype (so the page stays out of quirks mode). */
export function injectAuthMarker(html: string): string {
	const meta = '<meta name="ouroboros-auth" content="server">';
	const m = /<head(?:\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
	const at = m ? m.index + m[0].length : 0;
	return html.slice(0, at) + meta + html.slice(at);
}

/** The text of the built index.html, or undefined when it is missing or unreadable. */
function readIndex(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** A content-hashed Vite asset (`assets/name-<hash>.ext`, hash of 8+ base64url characters). */
const HASHED_ASSET = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export function startServer<M extends { type: string } = CustomMessage>({ sessions, session, port, host = randomLocalhost(), token = crypto.randomUUID(), onFirstConnect, authenticate, onFirstSession, settingsFor, feedbackFor, feedbackVisible, settings, wakeLock, feedback, webDir, appName: givenAppName, notification, onMessage, onConnect, updater, remote, remoteControl, onEnableRemote, onDisableRemote, onRestart, canRestart, version, extensions = [], contentSecurityPolicy, pageHeaders, hosted = false, authorizeMessage, links, maxFileBytes }: ServerOptions<M>) {
	/** Blank counts as unset, as it does for the page (which falls back to "Ouroboros" for an empty <title>). */
	const appName = givenAppName?.trim() || undefined;
	// Vite's index.html names content-hashed assets, so it changes with every build that changes anything. The page is read from
	// disk per request, so a rebuild under a running server serves a newer page than this process understands; remembering the
	// page we started with lets us tell each new socket (see `outdated` in `open`).
	const indexPath = !compiled && webDir ? `${webDir}/index.html` : undefined;
	// Unset when the UI was not built yet at startup: the first build a page then sees is the one this process serves.
	let startupIndex = indexPath ? readIndex(indexPath) : undefined;
	if (!isLocalHost(host)) throw new Error(`Invalid host "${host}": expected <label>.localhost.`);
	/** Who a request is from: the principal (undefined without `authenticate`), or "denied" for a 401. */
	const identify = async (req: Request, url: URL, pathToken?: string): Promise<{ principal?: Principal } | "denied"> => {
		if (!authenticate) return url.searchParams.get("token") === token || pathToken === token ? {} : "denied";
		let principal: Principal | undefined;
		try {
			principal = await authenticate(req);
		} catch {
			return "denied";
		}
		return principal === undefined ? "denied" : { principal };
	};
	/** The extensions with an `onRequest`, by name (validated as the app accepts each extension). */
	const extRoutes = new Map<string, { handle: NonNullable<ExtensionHandlers["onRequest"]>; isPublic?: (url: URL) => boolean }>();
	const pagePolicy = (wsOrigins: string[]) => {
		const d = defaultPageCsp(wsOrigins);
		return formatCsp(contentSecurityPolicy ? contentSecurityPolicy(d) : d);
	};
	// The app first: options and extensions are checked before the port is bound, so a refusal leaves nothing listening.
	// It reads the port only once a client or the remote control needs it.
	const app: App = createApp<ExtensionHandlers>({
		sessions, session, version, authenticated: authenticate !== undefined, onFirstSession, settingsFor, feedbackFor, feedbackVisible, onFirstConnect, settings, wakeLock, feedback, appName, notification, onMessage, updater, onConnect, remote, remoteControl, onEnableRemote, onDisableRemote, onRestart, canRestart, hosted, authorizeMessage, links, maxFileBytes, extensions, token,
		port: () => server.port!,
		registerExtension(h) {
			if (h.name !== undefined && !/^[a-z0-9][a-z0-9-]*$/i.test(h.name)) throw new Error(`Invalid extension name "${h.name}": expected one path segment (letters, digits, "-").`);
			if (!h.onRequest) return;
			if (h.name === undefined) throw new Error("An extension with onRequest needs a name.");
			if (extRoutes.has(h.name)) throw new Error(`Duplicate extension name "${h.name}".`);
			extRoutes.set(h.name, { handle: h.onRequest.bind(h), isPublic: h.publicRoutes?.bind(h) });
		},
	});
	/** The app's view of one open socket. */
	const clientOf = (ws: Bun.ServerWebSocket<WsData>): AppClient => ({
		...(ws.data.principal !== undefined && { principal: ws.data.principal }),
		sessionId: ws.data.id,
		send: (text) => void ws.send(text),
		isOpen: () => ws.readyState === 1,
		close: (code, reason) => void ws.close(code, reason),
	});

	let server: ReturnType<typeof Bun.serve<WsData>>;
	try {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port,
			async fetch(req, srv) {
				// DNS-rebinding guard: only loopback names reach the page. The random .localhost name is the one
				// printed; 127.0.0.1 and localhost stay accepted so persisted UI state (drafts, preferences in
				// localStorage) can still be reached on a stable origin.
				// With `remote`, the proxy's HTTPS name is accepted too (the proxy only listens on the tailnet/loopback side).
				const reqHost = req.headers.get("host") ?? "";
				const remoteHost = app.remoteHost;
				const proxied = remoteHost !== undefined && reqHost === app.remoteAuthority(srv.port!);
				if (!proxied && reqHost !== `${host}:${srv.port}` && reqHost !== `127.0.0.1:${srv.port}` && reqHost !== `localhost:${srv.port}`) {
					return new Response("Forbidden: unexpected Host header\n", { status: 403 });
				}
				const url = new URL(req.url);
				if (url.pathname === "/ws") {
					if (req.headers.get("origin") !== `${proxied ? "https" : "http"}://${reqHost}`) return new Response("Forbidden: bad Origin\n", { status: 403 });
					const who = await identify(req, url);
					if (who === "denied") return new Response("Unauthorized: bad token\n", { status: 401 });
					const { principal } = who;
					if (principal !== undefined) {
						try {
							await app.ensureSession(principal);
						} catch {
							return new Response("Forbidden: No session for this user\n", { status: 403 });
						}
					}
					const id = app.resolveSession(url.searchParams.get("session"), principal);
					return srv.upgrade(req, { data: { id, ...(principal !== undefined && { principal }) } satisfies WsData }) ? undefined : new Response("Expected a WebSocket upgrade\n", { status: 400 });
				}
				if (url.pathname === "/read-image") {
					// Preview of an image file an agent read; only paths recorded from read tool calls are served.
					const who = await identify(req, url);
					if (who === "denied" || req.method !== "GET") return new Response("Unauthorized\n", { status: 401 });
					const img = app.readImage(url.searchParams.get("session"), who.principal, url.searchParams.get("path") ?? "");
					const f = img && Bun.file(img.path);
					if (!img || !f || !(await f.exists())) return new Response("Not found\n", { status: 404 });
					return new Response(f, { headers: { "Content-Type": img.mimeType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
				}
				if (url.pathname === "/event-image") {
					// An image of the replayed history, by the content key the replay gave; immutable, so cacheable for good.
					const who = await identify(req, url);
					if (who === "denied" || req.method !== "GET") return new Response("Unauthorized\n", { status: 401 });
					const img = app.eventImage(who.principal, url.searchParams.get("ref") ?? "");
					if (!img || !(IMAGE_TYPES as readonly string[]).includes(img.mimeType)) return new Response("Not found\n", { status: 404 });
					return new Response(img.bytes, { headers: { "Content-Type": img.mimeType, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
				}
				// `/t/<token>/ext/<name>...`: an extension route whose token is in the path, for clients that can only append a
				// path to a fixed base URL. Nothing else is served under `/t/`.
				let pathToken: string | undefined;
				let extUrl = url;
				if (url.pathname.startsWith("/t/")) {
					const m = /^\/t\/([^/]+)(\/ext\/.*)$/.exec(url.pathname);
					if (!m) return new Response("Not found\n", { status: 404 });
					try {
						pathToken = decodeURIComponent(m[1]!);
					} catch {
						// Malformed: no path token, so the usual checks decide (404, 403, `authenticate`, else 401).
					}
					extUrl = new URL(url);
					extUrl.pathname = m[2]!;
				}
				if (extUrl.pathname.startsWith("/ext/")) {
					const name = extUrl.pathname.split("/")[2]!;
					const ext = extRoutes.get(name);
					if (!ext) return new Response("Not found\n", { status: 404 });
					// A cross-origin browser request (e.g. a form POST carrying an auth cookie) is refused; one without Origin passes.
					const origin = req.headers.get("origin");
					if (origin !== null && origin !== `${proxied ? "https" : "http"}://${reqHost}`) return new Response("Forbidden: bad Origin\n", { status: 403 });
					// A route the extension marks public checks its own credential: no identification. A throw fails closed.
					let isPublic = false;
					try {
						isPublic = ext.isPublic?.(extUrl) === true;
					} catch {
						// Not public: the usual identification decides.
					}
					const who = isPublic ? {} : await identify(req, extUrl, pathToken);
					if (who === "denied") return new Response("Unauthorized\n", { status: 401 });
					try {
						return (await ext.handle(req, extUrl, who)) ?? new Response("Not found\n", { status: 404 });
					} catch {
						return new Response("Internal error\n", { status: 500 });
					}
				}
				const file = webFile(url.pathname);
				if (!file || req.method !== "GET") return new Response("Not found\n", { status: 404 });
				// The compiled executable serves its embedded copy; nothing else in it is reachable by name.
				const path = compiled ? compiled.web[file] : webDir && `${webDir}/${file}`;
				const body = path ? Bun.file(path) : undefined;
				const found = !!body && (await body.exists());
				if (!found && file !== "index.html") return new Response("Not found\n", { status: 404 });
				let policy: string;
				try {
					policy = pagePolicy([`ws://${host}`, ...(app.remoteHost !== undefined ? [`wss://${app.remoteAuthority(srv.port!)}`] : [])]);
				} catch {
					// A bad `contentSecurityPolicy`: a generic error, not Bun's error page.
					return new Response("Internal error\n", { status: 500 });
				}
				const defaults = {
					"Content-Security-Policy": policy,
					// Vite's content-hashed assets never change under their name; everything else is fetched fresh.
					"Cache-Control": HASHED_ASSET.test(file) ? "public, max-age=31536000, immutable" : "no-store",
					"X-Content-Type-Options": "nosniff",
				};
				// Every response of the web UI goes through `pageHeaders`; a bad result (`Headers` throws) is a generic error.
				// Content-Encoding and Vary belong to the body, so they are applied after it and it cannot drop them.
				const respond = (content: BodyInit, contentType?: string, status?: number, encoding?: string, vary = false) => {
					try {
						const base = { ...defaults, ...(contentType ? { "Content-Type": contentType } : {}) };
						const headers = new Headers(pageHeaders ? pageHeaders(base, file) : base);
						if (vary) headers.append("Vary", "Accept-Encoding");
						if (encoding) headers.set("Content-Encoding", encoding);
						else headers.delete("Content-Encoding");
						return new Response(content, { status, headers });
					} catch {
						return new Response("Internal error\n", { status: 500 });
					}
				};
				if (!body || !found) return respond("The web UI is not built (or no webDir was given). Build it, then reload.\n", "text/plain; charset=utf-8", 500);
				if (file === "index.html" && (appName || authenticate)) {
					// The page reads its base title from <title> and the heading; the name is injected once, here. With
					// `authenticate` the page is marked (a meta tag, so no inline script) and needs no token.
					let html = await body.text();
					if (appName) html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(appName)}</title>`).replace(/<h1>[^<]*<\/h1>/, `<h1>${escapeHtml(appName)}</h1>`);
					if (authenticate) html = injectAuthMarker(html);
					return respond(html, "text/html; charset=utf-8");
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
					return respond(text, "application/manifest+json");
				}
				const type = file === "sw.js" ? "text/javascript; charset=utf-8" : file === "index.html" ? "text/html; charset=utf-8" : undefined;
				// A precompressed sibling (`x.js.br` / `x.js.gz`) wins over compressing here.
				const sibling = (ext: "br" | "gz") => (compiled ? compiled.web[`${file}.${ext}`] : `${path}.${ext}`);
				const { content, encoding, vary } = await webFileBody(file, path!, body, req.headers.get("accept-encoding"), sibling);
				// An encoded body (perhaps the `.br` file itself) carries the original file's type.
				return respond(content, encoding ? (type ?? body.type) : type, undefined, encoding, vary);
			},
			websocket: {
				data: {} as WsData,
				maxPayloadLength: maxFileBytes ? MAX_OVERRIDE_MESSAGE_BYTES : MAX_MESSAGE_BYTES,
				open(ws) {
					const client = clientOf(ws);
					ws.data.client = client;
					if (!app.connect(client)) return;
					// Async so it never delays the sends of `connect`; a read failure just means no notice.
					if (indexPath) {
						void Bun.file(indexPath).text().then((now) => {
							if (startupIndex === undefined) startupIndex = now;
							else if (now !== startupIndex && ws.readyState === 1) ws.send(JSON.stringify({ type: "outdated" }));
						}, () => {});
					}
				},
				close(ws) {
					if (ws.data.client) app.disconnect(ws.data.client);
				},
				message(ws, raw) {
					if (ws.data.client) app.message(ws.data.client, raw);
				},
			},
		});
	} catch (e) {
		// The port could not be bound: stop what the app started (its extensions and followers).
		app.stop();
		throw e;
	}

	return {
		port: server.port!,
		host,
		token,
		url: `http://${host}:${server.port}/?token=${token}`,
		/** The page through the HTTPS reverse proxy, when `remote` is set. */
		get remoteUrl() {
			return app.remoteUrl;
		},
		/** Accepts the proxy's HTTPS name from now on (Host check, CSP, remoteUrl), as the `remote` option does. */
		enableRemote(hostname: string) {
			app.enableRemote(hostname);
		},
		/** Tells every page whether the proxy serves remoteUrl now ({ type: "remote", url } or without url). */
		setRemoteLive(live: boolean) {
			app.setRemoteLive(live);
		},
		/** Sends a message to every connected client, whatever session it shows; with `principal`, only to that user's clients. */
		publish<Message extends { type: string }>(msg: Message, principal?: Principal) {
			app.publish(msg, principal);
		},
		stop() {
			app.stop();
			server.stop(true);
		},
	};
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
