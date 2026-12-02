// Localhost-only HTTP + WebSocket server for the web UI.

import { compiled } from "./compiled.ts";
import { ROLES, type Session } from "./session.ts";
import type { SettingsStore } from "./settings.ts";
import type { WakeLock } from "./wakelock.ts";
import { MAX_IMAGE_BYTES, MAX_IMAGES, type ClientMessage, type QuestionAnswer, type Role } from "./types.ts";

/** Largest WebSocket message: a full set of base64 images plus text. */
export const MAX_MESSAGE_BYTES = Math.ceil((MAX_IMAGES * MAX_IMAGE_BYTES * 4) / 3) + 1024 * 1024;

/** Vite build output (`bun run build`). */
const WEB_DIR = `${import.meta.dir}/../web/dist`;
/** "/" or a hashed Vite asset; anything else (including path traversal) is not served. */
const webFile = (path: string) => (path === "/" ? "index.html" : /^\/assets\/[\w.-]+$/.test(path) && !path.includes("..") ? path.slice(1) : undefined);

export interface ServerOptions {
	session: Session;
	/** 0 picks a free port (tests). */
	port: number;
	token?: string;
	/** Called once, when the first WebSocket client connects. */
	onFirstConnect?: () => void;
	/** Global settings and the wake lock they drive; the page can view and change them. */
	settings?: SettingsStore;
	wakeLock?: WakeLock;
}

export function startServer({ session, port, token = crypto.randomUUID(), onFirstConnect, settings, wakeLock }: ServerOptions) {
	let connected = false;
	const settingsMsg = () => settings && JSON.stringify({ type: "settings", settings: settings.get(), ...(wakeLock && { status: wakeLock.status() }) });

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		async fetch(req, srv) {
			const host = req.headers.get("host") ?? "";
			if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) {
				return new Response("Forbidden: unexpected Host header\n", { status: 403 });
			}
			const url = new URL(req.url);
			if (url.pathname === "/ws") {
				if (req.headers.get("origin") !== `http://${host}`) return new Response("Forbidden: bad Origin\n", { status: 403 });
				if (url.searchParams.get("token") !== token) return new Response("Unauthorized: bad token\n", { status: 401 });
				return srv.upgrade(req) ? undefined : new Response("Expected a WebSocket upgrade\n", { status: 400 });
			}
			if (url.pathname === "/read-image") {
				// Preview of an image file an agent read; only paths recorded from read tool calls are served.
				if (url.searchParams.get("token") !== token || req.method !== "GET") return new Response("Unauthorized\n", { status: 401 });
				const img = session.readImage(url.searchParams.get("path") ?? "");
				const f = img && Bun.file(img.path);
				if (!img || !f || !(await f.exists())) return new Response("Not found\n", { status: 404 });
				return new Response(f, { headers: { "Content-Type": img.mimeType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
			}
			const file = webFile(url.pathname);
			if (!file || req.method !== "GET") return new Response("Not found\n", { status: 404 });
			// The compiled executable serves its embedded copy; nothing else in it is reachable by name.
			const path = compiled ? compiled.web[file] : `${WEB_DIR}/${file}`;
			const body = path ? Bun.file(path) : undefined;
			const headers = {
				"Content-Security-Policy": `default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws://${host}; frame-ancestors 'none'`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			};
			if (!body || !(await body.exists())) {
				if (file !== "index.html") return new Response("Not found\n", { status: 404 });
				return new Response("The web UI is not built. Run `bun run build`, then reload.\n", {
					status: 500,
					headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
				});
			}
			return new Response(body, { headers });
		},
		websocket: {
			maxPayloadLength: MAX_MESSAGE_BYTES,
			open(ws) {
				ws.send(JSON.stringify({ type: "replay", events: session.history() }));
				ws.send(JSON.stringify({ type: "state", state: session.snapshot() }));
				const sm = settingsMsg();
				if (sm) ws.send(sm);
				ws.subscribe("events");
				if (!connected) {
					connected = true;
					onFirstConnect?.();
				}
			},
			message(ws, raw) {
				handle(session, settings, String(raw), (msg) => ws.send(JSON.stringify(msg))).catch((e) =>
					ws.send(JSON.stringify({ type: "rejected", message: e instanceof Error ? e.message : String(e) })),
				);
			},
		},
	});

	const publishSettings = () => {
		const sm = settingsMsg();
		if (sm) server.publish("events", sm);
	};
	const unsubs = [
		session.subscribe((e) => server.publish("events", JSON.stringify(e))),
		session.subscribeBtw((e) => server.publish("events", JSON.stringify(e))),
		settings?.subscribe(publishSettings),
		wakeLock?.subscribe(publishSettings),
	];
	session.startUsagePolling();
	return {
		port: server.port!,
		token,
		url: `http://127.0.0.1:${server.port}/?token=${token}`,
		stop() {
			for (const u of unsubs) u?.();
			session.stopUsagePolling();
			server.stop(true);
		},
	};
}

const isRole = (r: unknown): r is Role => ROLES.includes(r as Role);

async function handle(session: Session, settings: SettingsStore | undefined, raw: string, reply: (msg: unknown) => void): Promise<void> {
	const m = JSON.parse(raw) as ClientMessage;
	const role = "role" in m ? m.role : undefined;
	if (role !== undefined && !isRole(role)) throw new Error(`Unknown role "${role}".`);
	switch (m.type) {
		case "chat":
			return session.chat(m.role, String(m.text ?? ""), m.images);
		case "steer":
			return session.steer(m.role, String(m.text ?? ""), m.images);
		case "sendNow":
			return session.sendNow(m.role);
		case "loop":
			return session.startLoop(m.task, m.images);
		case "stop":
			return session.stop();
		case "handOver":
			return session.handOver();
		case "continueLoop":
			return session.continueLoop();
		case "setModel":
			return session.setModel(m.role, String(m.spec ?? ""));
		case "setEffort":
			return session.setEffort(m.role, m.effort);
		case "setRounds":
			return session.setRounds(Number(m.rounds));
		case "setFinish":
			return session.setFinish(m.finish);
		case "reset":
			return session.reset(m.role);
		case "listModels":
			return reply({ type: "models", models: await session.listModels() });
		case "permission":
			return session.answerPermission(String(m.id), m.allow === true);
		case "setSettings":
			if (!settings) throw new Error("Settings are not available.");
			settings.update(m.settings);
			return;
		case "btw":
			return session.btw(m.role, String(m.text ?? ""));
		case "btwClose":
			return session.btwClose(m.role);
		case "question":
			return session.answerQuestion(String(m.id), parseAnswers(m.answers));
		default:
			throw new Error(`Unknown message type "${(m as { type?: unknown }).type}".`);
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
