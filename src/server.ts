// Localhost-only HTTP + WebSocket server for the web UI.

import { ROLES, type Session } from "./session.ts";
import { MAX_IMAGE_BYTES, MAX_IMAGES, type ClientMessage, type Role } from "./types.ts";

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
}

export function startServer({ session, port, token = crypto.randomUUID(), onFirstConnect }: ServerOptions) {
	let connected = false;
	const sameOrigin = (host: string) => `http://${host}`;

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
				if (req.headers.get("origin") !== sameOrigin(host)) return new Response("Forbidden: bad Origin\n", { status: 403 });
				if (url.searchParams.get("token") !== token) return new Response("Unauthorized: bad token\n", { status: 401 });
				return srv.upgrade(req) ? undefined : new Response("Expected a WebSocket upgrade\n", { status: 400 });
			}
			const file = webFile(url.pathname);
			if (!file || req.method !== "GET") return new Response("Not found\n", { status: 404 });
			const body = Bun.file(`${WEB_DIR}/${file}`);
			const headers = {
				"Content-Security-Policy": `default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws://${host}; frame-ancestors 'none'`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			};
			if (!(await body.exists())) {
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
				ws.subscribe("events");
				if (!connected) {
					connected = true;
					onFirstConnect?.();
				}
			},
			message(ws, raw) {
				handle(session, String(raw), (msg) => ws.send(JSON.stringify(msg))).catch((e) =>
					ws.send(JSON.stringify({ type: "rejected", message: e instanceof Error ? e.message : String(e) })),
				);
			},
		},
	});

	const unsubscribe = session.subscribe((e) => server.publish("events", JSON.stringify(e)));
	return {
		port: server.port!,
		token,
		url: `http://127.0.0.1:${server.port}/?token=${token}`,
		stop() {
			unsubscribe();
			server.stop(true);
		},
	};
}

const isRole = (r: unknown): r is Role => ROLES.includes(r as Role);

async function handle(session: Session, raw: string, reply: (msg: unknown) => void): Promise<void> {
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
		case "continueLoop":
			return session.continueLoop();
		case "setModel":
			return session.setModel(m.role, String(m.spec ?? ""));
		case "setEffort":
			return session.setEffort(m.role, m.effort);
		case "setRounds":
			return session.setRounds(Number(m.rounds));
		case "reset":
			return session.reset(m.role);
		case "listModels":
			return reply({ type: "models", models: await session.listModels() });
		case "permission":
			return session.answerPermission(String(m.id), m.allow === true);
		default:
			throw new Error(`Unknown message type "${(m as { type?: unknown }).type}".`);
	}
}
