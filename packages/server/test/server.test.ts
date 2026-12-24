import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedbackStore } from "@get-ouroboros/ouroboros-core";
import { SettingsStore } from "@get-ouroboros/ouroboros-core";
import { randomLocalhost, startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { RemoteControl, type Tailnet } from "../src/tailscale.ts";
import { Updater } from "../src/update.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

let builder: FakeBackend | undefined;
let simplifier: FakeBackend | undefined;
const session = new Session({
	create: (kind, o) => {
		const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
		if (o.role === "builder") builder = b;
		if (o.role === "simplifier") simplifier = b;
		return b;
	},
	parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
	cwd: "/tmp",
	builder: { spec: "claude:opus" },
	simplifier: { spec: "agy:gemini" },
	rounds: 1,
});
const webDir = `${import.meta.dir}/../../web/dist`;
const host = randomLocalhost();
const server = startServer({ session, port: 0, host, token: "secret", webDir });
const base = `http://${server.host}:${server.port}`;
afterAll(() => server.stop());

const upgradeHeaders = (extra: Record<string, string>) => ({
	Upgrade: "websocket",
	Connection: "Upgrade",
	"Sec-WebSocket-Version": "13",
	"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
	...extra,
});

/** An open, authorised client socket (of `srv`, default the shared server) and a poller over the messages it has received. */
async function connect(srv: { host: string; port: number } = server) {
	const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=secret`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

const built = await Bun.file(`${webDir}/index.html`).exists();

test.if(built)("serves the built page and its assets for its random .localhost, 127.0.0.1 and localhost Hosts only", async () => {
	const ok = await fetch(`${base}/`);
	expect(ok.status).toBe(200);
	expect(ok.headers.get("content-security-policy")).toContain("default-src 'self'");
	const html = await ok.text();
	expect(html).toContain("<title>Ouroboros</title>");
	const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)![1]!;
	expect((await fetch(`${base}${asset}`, { headers: { Host: `localhost:${server.port}` } })).status).toBe(200);
	const icon = /<link rel="icon"[^>]*href="(\/assets\/[^"]+\.svg)"/.exec(html)![1]!;
	const iconRes = await fetch(`${base}${icon}`);
	expect(iconRes.status).toBe(200);
	expect(iconRes.headers.get("content-type")).toContain("image/svg+xml");
	expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
	expect((await fetch(`${base}/assets/%2e%2e%2f%2e%2e%2fpackage.json`)).status).toBe(404);
	expect((await fetch(`${base}/index.html`)).status).toBe(404);
	expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(404);
	expect((await fetch(`${base}/`, { headers: { Host: `evil.example:${server.port}` } })).status).toBe(403);
	expect((await fetch(`${base}/`, { headers: { Host: "127.0.0.1:1" } })).status).toBe(403);
	expect((await fetch(`${base}/`, { headers: { Host: `${randomLocalhost()}:${server.port}` } })).status).toBe(403);
	expect((await fetch(`${base}/`, { headers: { Host: `${host}:1` } })).status).toBe(403);
	expect((await fetch(`${base}/`, { headers: { Host: `127.0.0.1:${server.port}` } })).status).toBe(200);
	expect((await fetch(`${base}/../package.json`)).status).toBe(404);
});

test.if(built)("serves the service worker, manifest and app icons from the web root, the manifest named after appName", async () => {
	const sw = await fetch(`${base}/sw.js`);
	expect(sw.status).toBe(200);
	expect(sw.headers.get("content-type")).toContain("text/javascript");
	for (const icon of ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png"]) {
		const res = await fetch(`${base}${icon}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("image/png");
	}
	expect((await fetch(`${base}/favicon.svg`)).status).toBe(404);
	const named = startServer({ session, port: 0, token: "secret", webDir, appName: "Acme" });
	try {
		const res = await fetch(`http://127.0.0.1:${named.port}/manifest.webmanifest`);
		expect(res.headers.get("content-type")).toContain("application/manifest+json");
		expect(await res.json()).toMatchObject({ name: "Acme", short_name: "Acme", display: "standalone" });
	} finally {
		named.stop();
	}
});

test.if(!built)("asks for a build when packages/web/dist is missing", async () => {
	const res = await fetch(`${base}/`);
	expect(res.status).toBe(500);
	expect(await res.text()).toContain("not built");
});

function ws(path: string, h: Record<string, string>) {
	return fetch(`${base}${path}`, { headers: upgradeHeaders(h) });
}

test("a socket is told the page is outdated only once index.html changed since the server started", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	await Bun.write(`${dir}/index.html`, "<script src=\"/assets/a.js\"></script>");
	const srv = startServer({ session, port: 0, token: "secret", webDir: dir });
	try {
		const first = await connect(srv);
		await first.waitFor((m) => m.type === "sessions");
		await Bun.sleep(100);
		expect(first.msgs.some((m) => m.type === "outdated")).toBe(false);
		first.sock.close();
		await Bun.write(`${dir}/index.html`, "<script src=\"/assets/b.js\"></script>");
		const second = await connect(srv);
		expect(await second.waitFor((m) => m.type === "outdated")).toBeDefined();
		second.sock.close();
	} finally {
		srv.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a server started before the web UI was built adopts the first build and flags only a later rebuild", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	const srv = startServer({ session, port: 0, token: "secret", webDir: dir });
	try {
		await Bun.write(`${dir}/index.html`, "<script src=\"/assets/a.js\"></script>");
		const first = await connect(srv);
		await first.waitFor((m) => m.type === "sessions");
		await Bun.sleep(100);
		expect(first.msgs.some((m) => m.type === "outdated")).toBe(false);
		first.sock.close();
		await Bun.write(`${dir}/index.html`, "<script src=\"/assets/b.js\"></script>");
		const second = await connect(srv);
		expect(await second.waitFor((m) => m.type === "outdated")).toBeDefined();
		second.sock.close();
	} finally {
		srv.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the version message carries a boot id that is the same per server and new per server process", async () => {
	const a = startServer({ session, port: 0, token: "secret", version: "1.0.0" });
	const b = startServer({ session, port: 0, token: "secret", version: "1.0.0" });
	try {
		const [a1, a2, b1] = await Promise.all([connect(a), connect(a), connect(b)]);
		const [va1, va2, vb1] = await Promise.all([a1, a2, b1].map((c) => c.waitFor((m) => m.type === "version")));
		for (const c of [a1, a2, b1]) c.sock.close();
		expect(va1.version).toBe("1.0.0");
		expect(typeof va1.boot).toBe("string");
		expect(va2.boot).toBe(va1.boot);
		expect(vb1.boot).not.toBe(va1.boot);
	} finally {
		a.stop();
		b.stop();
	}
});

test("without onRestart the page is not told it is restartable and a restart request is rejected", async () => {
	const { sock, msgs, waitFor } = await connect();
	await waitFor((m) => m.type === "sessions");
	sock.send(JSON.stringify({ type: "restart", id: "r1" }));
	const rej = await waitFor((m) => m.type === "rejected" && m.id === "r1");
	sock.close();
	expect(rej.message).toContain("Unknown message type");
	expect(msgs.some((m) => m.type === "restartable")).toBe(false);
});

test("disableRemote replies remoteDisabled after onDisableRemote, with its error when it rejects, and is refused without it", async () => {
	let fail = false;
	let calls = 0;
	const srv = startServer({ session, port: 0, token: "secret", onDisableRemote: async () => { calls++; if (fail) throw new Error("serve stuck"); } });
	const bare = startServer({ session, port: 0, token: "secret" });
	try {
		const { sock, waitFor } = await connect(srv);
		sock.send(JSON.stringify({ type: "disableRemote", id: "d1" }));
		expect((await waitFor((m) => m.type === "remoteDisabled" && m.id === "d1")).error).toBeUndefined();
		fail = true;
		sock.send(JSON.stringify({ type: "disableRemote", id: "d2" }));
		expect((await waitFor((m) => m.type === "remoteDisabled" && m.id === "d2")).error).toBe("serve stuck");
		sock.close();
		expect(calls).toBe(2);
		const b = await connect(bare);
		b.sock.send(JSON.stringify({ type: "disableRemote", id: "d3" }));
		expect((await b.waitFor((m) => m.type === "rejected" && m.id === "d3")).message).toMatch(/not available/);
		b.sock.close();
	} finally {
		srv.stop();
		bare.stop();
	}
});

/** Polls until `ok` holds, for up to a second. */
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(10);
};

test("with onRestart the page is told it is restartable, and a restart replies first, then runs the returned function", async () => {
	const order: string[] = [];
	const srv = startServer({ session, port: 0, token: "secret", onRestart: async () => () => void order.push("restart") });
	try {
		const { sock, msgs, waitFor } = await connect(srv);
		const ready = await waitFor((m) => m.type === "restartable");
		expect(typeof ready.boot).toBe("string");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		const done = await waitFor((m) => m.type === "restarted" && m.id === "r1");
		order.push("replied");
		expect(done.error).toBeUndefined();
		expect(order).toEqual(["replied"]);
		await until(() => order.length >= 2);
		sock.close();
		expect(order).toEqual(["replied", "restart"]);
		expect(msgs.some((m) => m.type === "rejected")).toBe(false);
	} finally {
		srv.stop();
	}
});

test("a restart request is refused while the updater is installing an update", async () => {
	let restarted = 0;
	const updater = { installing: true, get: () => ({}), subscribe: () => () => {} } as unknown as Updater;
	const srv = startServer({ session, port: 0, token: "secret", updater, onRestart: async () => () => void restarted++ });
	try {
		const { sock, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "restartable");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r1")).error).toBe("An update is being installed.");
		await Bun.sleep(150);
		sock.close();
		expect(restarted).toBe(0);
	} finally {
		srv.stop();
	}
});

test("restartable carries available and the downloaded version, and follows canRestart and the updater", async () => {
	const listeners = new Set<(s: unknown) => void>();
	const fake = { installing: false, status: {} as { downloaded?: string }, get() { return this.status; }, subscribe: (fn: (s: unknown) => void) => (listeners.add(fn), () => listeners.delete(fn)) };
	const change = () => { for (const fn of listeners) fn(fake.status); };
	let allowed = false;
	const srv = startServer({ session, port: 0, token: "secret", updater: fake as unknown as Updater, canRestart: () => allowed, onRestart: async () => () => {} });
	try {
		const a = await connect(srv);
		const first = await a.waitFor((m) => m.type === "restartable");
		expect(first.available).toBe(false);
		expect(first.version).toBeUndefined();
		const seen = () => a.msgs.filter((m) => m.type === "restartable");
		// No change, no new message.
		change();
		await Bun.sleep(20);
		expect(seen().length).toBe(1);
		allowed = true;
		fake.status = { downloaded: "2.0.0" };
		change();
		await until(() => seen().length === 2);
		expect(seen()[1]).toMatchObject({ available: true, version: "2.0.0", boot: first.boot });
		// A newer download running: not available.
		fake.installing = true;
		change();
		await until(() => seen().length === 3);
		expect(seen()[2]).toMatchObject({ available: false, version: "2.0.0" });
		// A new connection gets the current value.
		const b = await connect(srv);
		expect((await b.waitFor((m) => m.type === "restartable")).available).toBe(false);
		a.sock.close();
		b.sock.close();
	} finally {
		srv.stop();
	}
});

test("restartable is available by default, and a check is refused once a restart is under way", async () => {
	let checks = 0;
	let release!: () => void;
	const updater = { installing: false, check: async () => void checks++, get: () => ({}), subscribe: () => () => {} } as unknown as Updater;
	const srv = startServer({ session, port: 0, token: "secret", updater, onRestart: async () => { await new Promise<void>((r) => (release = r)); return () => {}; } });
	try {
		const { sock, waitFor } = await connect(srv);
		expect((await waitFor((m) => m.type === "restartable")).available).toBe(true);
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		await until(() => release !== undefined);
		sock.send(JSON.stringify({ type: "checkUpdate", id: "c1" }));
		expect((await waitFor((m) => m.type === "rejected" && m.id === "c1")).message).toBe("Already restarting.");
		release();
		await waitFor((m) => m.type === "restarted" && m.id === "r1");
		sock.close();
		expect(checks).toBe(0);
	} finally {
		srv.stop();
	}
});

test("an update install is refused once a restart is under way", async () => {
	let installs = 0;
	let release!: () => void;
	const updater = { installing: false, install: async () => void installs++, get: () => ({}), subscribe: () => () => {} } as unknown as Updater;
	const srv = startServer({
		session,
		port: 0,
		token: "secret",
		updater,
		onRestart: async () => {
			await new Promise<void>((r) => (release = r));
			return () => {};
		},
	});
	try {
		const { sock, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "restartable");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		await until(() => release !== undefined);
		sock.send(JSON.stringify({ type: "installUpdate", id: "u1" }));
		expect((await waitFor((m) => m.type === "rejected" && m.id === "u1")).message).toBe("Already restarting.");
		release();
		await waitFor((m) => m.type === "restarted" && m.id === "r1");
		sock.close();
		expect(installs).toBe(0);
	} finally {
		srv.stop();
	}
});

test("a restart is refused when an update install began while onRestart ran", async () => {
	let restarted = 0;
	let prepared = 0;
	const updater = { installing: false, get: () => ({}), subscribe: () => () => {} } as unknown as { installing: boolean } & Updater;
	const srv = startServer({
		session,
		port: 0,
		token: "secret",
		updater,
		onRestart: async () => {
			if (++prepared === 1) updater.installing = true;
			return () => void restarted++;
		},
	});
	try {
		const { sock, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "restartable");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r1")).error).toBe("An update is being installed.");
		// The refusal leaves no restart pending, so one can go ahead once the install is over (here, failed).
		updater.installing = false;
		sock.send(JSON.stringify({ type: "restart", id: "r2" }));
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r2")).error).toBeUndefined();
		await until(() => restarted === 1);
		sock.close();
		expect(prepared).toBe(2);
	} finally {
		srv.stop();
	}
});

test("a rejecting onRestart replies with the error, and a later restart can be retried", async () => {
	const errors = [new Error("build failed"), new Error()];
	let calls = 0;
	const srv = startServer({ session, port: 0, token: "secret", onRestart: async () => { throw errors[calls++]; } });
	try {
		const { sock, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "restartable");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		const first = await waitFor((m) => m.type === "restarted" && m.id === "r1");
		sock.send(JSON.stringify({ type: "restart", id: "r2" }));
		const second = await waitFor((m) => m.type === "restarted" && m.id === "r2");
		sock.close();
		expect(first.error).toBe("build failed");
		// An Error without a message still reports a non-empty error, so the page doesn't wait on "Restarting…".
		expect(second.error).toBe("Error");
		expect(calls).toBe(2);
	} finally {
		srv.stop();
	}
});

test("overlapping restarts: a second request, while onRestart runs or before the restart, is refused", async () => {
	let release!: () => void;
	let prepared = 0;
	let restarted = 0;
	const srv = startServer({
		session,
		port: 0,
		token: "secret",
		onRestart: async () => {
			prepared++;
			await new Promise<void>((r) => (release = r));
			return () => void restarted++;
		},
	});
	try {
		const { sock, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "restartable");
		sock.send(JSON.stringify({ type: "restart", id: "r1" }));
		await until(() => prepared > 0);
		sock.send(JSON.stringify({ type: "restart", id: "r2" }));
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r2")).error).toBe("Already restarting.");
		release();
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r1")).error).toBeUndefined();
		// Within the 100 ms before the restart runs.
		sock.send(JSON.stringify({ type: "restart", id: "r3" }));
		expect((await waitFor((m) => m.type === "restarted" && m.id === "r3")).error).toBe("Already restarting.");
		await until(() => restarted > 0);
		sock.close();
		expect(prepared).toBe(1);
		expect(restarted).toBe(1);
	} finally {
		srv.stop();
	}
});

test("stop() cancels a restart that is getting ready or about to run", async () => {
	let restarted = 0;
	const srv = startServer({ session, port: 0, token: "secret", onRestart: async () => () => void restarted++ });
	const { sock, waitFor } = await connect(srv);
	await waitFor((m) => m.type === "restartable");
	sock.send(JSON.stringify({ type: "restart", id: "r1" }));
	await waitFor((m) => m.type === "restarted" && m.id === "r1");
	srv.stop();
	await Bun.sleep(200);
	expect(restarted).toBe(0);

	// Stopped while onRestart is still getting ready: no reply and no restart either.
	let release!: () => void;
	let preparing = false;
	const slow = startServer({
		session,
		port: 0,
		token: "secret",
		onRestart: async () => {
			preparing = true;
			await new Promise<void>((r) => (release = r));
			return () => void restarted++;
		},
	});
	const two = await connect(slow);
	await two.waitFor((m) => m.type === "restartable");
	two.sock.send(JSON.stringify({ type: "restart", id: "r1" }));
	await until(() => preparing);
	slow.stop();
	release();
	await Bun.sleep(200);
	expect(restarted).toBe(0);
});

test("WebSocket upgrade needs a same-origin Origin, the right Host, and the token", async () => {
	const origin = base;
	expect((await ws("/ws?token=secret", { Origin: "http://evil.example" })).status).toBe(403);
	expect((await ws("/ws?token=secret", {})).status).toBe(403);
	expect((await ws("/ws?token=secret", { Origin: origin, Host: `evil.example:${server.port}` })).status).toBe(403);
	expect((await ws("/ws", { Origin: origin })).status).toBe(401);
	expect((await ws("/ws?token=wrong", { Origin: origin })).status).toBe(401);
	expect((await ws("/ws?token=secret", { Origin: `http://${randomLocalhost()}:${server.port}` })).status).toBe(403);
	expect((await ws("/ws?token=secret", { Origin: origin })).status).toBe(101);
	expect(server.url).toBe(`${base}/?token=secret`);
	expect(() => startServer({ session, port: 0, host: "evil.com" })).toThrow();
});

test("remote: the proxy's HTTPS name is accepted with an https Origin, and nothing looser", async () => {
	const remote = startServer({ session, port: 0, token: "secret", webDir, remote: { hostname: "mac.example.ts.net" } });
	try {
		const p = remote.port;
		const name = `mac.example.ts.net:${p}`;
		const local = `http://127.0.0.1:${p}`;
		const get = (path: string, h: Record<string, string>) => fetch(`${local}${path}`, { headers: upgradeHeaders(h) });
		expect(remote.remoteUrl).toBe(`https://${name}/?token=secret`);
		expect(server.remoteUrl).toBeUndefined();
		expect((await get("/ws?token=secret", { Host: name, Origin: `https://${name}` })).status).toBe(101);
		expect((await get("/ws?token=secret", { Host: name, Origin: `http://${name}` })).status).toBe(403);
		expect((await get("/ws?token=secret", { Host: name, Origin: local })).status).toBe(403);
		expect((await get("/ws?token=secret", { Host: `127.0.0.1:${p}`, Origin: `https://${name}` })).status).toBe(403);
		expect((await get("/ws?token=secret", { Host: "mac.example.ts.net:1", Origin: "https://mac.example.ts.net:1" })).status).toBe(403);
		expect((await get("/ws?token=secret", { Host: `other.example.ts.net:${p}`, Origin: `https://other.example.ts.net:${p}` })).status).toBe(403);
		expect((await get("/ws?token=wrong", { Host: name, Origin: `https://${name}` })).status).toBe(401);
		const page = await fetch(`${local}/`, { headers: { Host: name } });
		expect(page.status).not.toBe(403);
		expect(page.headers.get("content-security-policy")).toContain(`wss://${name}`);
		expect((await fetch(`${base}/`, { headers: { Host: `mac.example.ts.net:${server.port}` } })).status).toBe(403);
	} finally {
		remote.stop();
	}
	expect(() => startServer({ session, port: 0, remote: { hostname: "a.b; script-src *" } })).toThrow();
});

test("a connected client gets replay + state, live events, and rejections", async () => {
	await session.chat("builder", "before connect");
	const { sock, waitFor } = await connect();

	const replay = await waitFor((m) => m.type === "replay");
	expect(replay.events.some((e: any) => e.type === "user" && e.text === "before connect")).toBe(true);
	expect(await waitFor((m) => m.type === "state")).toBeTruthy();

	sock.send(JSON.stringify({ type: "chat", role: "simplifier", text: "live" }));
	expect(await waitFor((m) => m.type === "turn-end" && m.role === "simplifier")).toBeTruthy();
	sock.send(JSON.stringify({ type: "setEffort", role: "simplifier", effort: "high" }));
	expect((await waitFor((m) => m.type === "rejected")).message).toMatch(/agy model id/);
	sock.send(JSON.stringify({ type: "listModels" }));
	expect((await waitFor((m) => m.type === "models")).models.claude).toBeArray();
	sock.send(JSON.stringify({ type: "listModels", id: "req-1" }));
	expect((await waitFor((m) => m.type === "models" && m.id === "req-1")).models.claude).toBeArray();
	sock.send(JSON.stringify({ type: "listCommands", role: "simplifier", id: "req-2" }));
	const cmds = await waitFor((m) => m.type === "commands" && m.id === "req-2");
	expect(cmds.role).toBe("simplifier");
	expect(cmds.commands).toBeArray();
	sock.send(JSON.stringify({ type: "listModels", id: 7 }));
	const bad = await waitFor((m) => m.type === "rejected" && /must be a string/.test(m.message));
	expect(bad.message).toMatch(/must be a string/);
	expect(bad.id).toBeUndefined();
	sock.close();
});

test("hidden on a chat or after message reaches the session's user event", async () => {
	const { sock, waitFor } = await connect();
	await waitFor((m) => m.type === "state");
	sock.send(JSON.stringify({ type: "chat", role: "simplifier", text: "psst", hidden: true }));
	expect(await waitFor((m) => m.type === "user" && m.text === "psst")).toMatchObject({ source: "chat", hidden: true });
	sock.send(JSON.stringify({ type: "after", role: "simplifier", text: "psst2", hidden: true }));
	expect(await waitFor((m) => m.type === "user" && m.text === "psst2")).toMatchObject({ hidden: true });
	sock.send(JSON.stringify({ type: "chat", role: "simplifier", text: "loud", hidden: false }));
	expect((await waitFor((m) => m.type === "user" && m.text === "loud")).hidden).toBeUndefined();
	sock.close();
});

test("a loop message with review starts review rounds with the instructions", async () => {
	const { sock, waitFor } = await connect();
	await waitFor((m) => m.type === "state");
	const before = simplifier!.prompts.length;
	sock.send(JSON.stringify({ type: "loop", review: "focus on auth" }));
	expect(await waitFor((m) => m.type === "user" && m.source === "review")).toMatchObject({ role: "simplifier", text: "focus on auth" });
	for (let i = 0; i < 100 && simplifier!.prompts.length === before; i++) await Bun.sleep(10);
	expect(simplifier!.prompts[before]).toContain("focus on auth");
	for (let i = 0; i < 100 && session.snapshot().busy; i++) await Bun.sleep(10);
	sock.close();
});

const pngImage = (n: number) => ({ mimeType: "image/png", data: Buffer.from(`img-${n}`).toString("base64") });

test("an edit's drop removes attachments; a malformed drop is ignored", async () => {
	class RewindBackend extends FakeBackend {
		checkpoint() {
			return String(this.prompts.length);
		}
		async rewind(cp: string) {
			this.prompts.splice(Number(cp));
		}
	}
	const editable = new Session({
		create: (kind, o) => new RewindBackend(kind, o.role, o.model),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd: "/tmp",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const srv = startServer({ session: editable, port: 0, host, token: "secret", webDir });
	try {
		const { sock, msgs, waitFor } = await connect(srv);
		await waitFor((m) => m.type === "state");
		sock.send(JSON.stringify({ type: "chat", role: "builder", text: "look", images: [pngImage(0), pngImage(1)] }));
		const last = () => msgs.filter((m) => m.type === "user" && m.source === "chat").at(-1);
		await waitFor((m) => m.type === "turn-end");
		expect(last().images).toHaveLength(2);
		let edits = 0;
		// Each edit replaces the message (new mid); wait for its replacement to arrive.
		const edit = async (drop: unknown, text: string) => {
			const before = msgs.length;
			sock.send(JSON.stringify({ type: "edit", role: "builder", mid: last().mid, text, drop }));
			edits++;
			for (let i = 0; i < 100 && !msgs.slice(before).some((m) => m.type === "user" && m.text === text); i++) await Bun.sleep(10);
			expect(msgs.slice(before).some((m) => m.type === "rejected")).toBe(false);
			return last();
		};
		for (const [i, bad] of [{ images: "0" }, { images: [0.5, "1"] }, 5, null].entries()) {
			expect((await edit(bad, `bad ${i}`)).images).toHaveLength(2);
		}
		const kept = await edit({ images: [0] }, "good");
		expect(kept.images).toHaveLength(1);
		expect(edits).toBe(5);
		sock.close();
	} finally {
		srv.stop();
	}
});

test("question answers from a client reach the asking backend; malformed ones are rejected", async () => {
	let answers: unknown;
	builder!.replies = [
		async () => {
			answers = await builder!.opts!.askQuestion!([{ question: "Q?", header: "Q", multiSelect: true, options: [{ label: "A", description: "a" }] }]);
			return { text: "", stopReason: "end_turn" };
		},
	];
	const { sock, waitFor } = await connect();
	const turn = session.chat("builder", "ask me");
	const q = await waitFor((m) => m.type === "question");
	expect(q.questions[0].question).toBe("Q?");
	sock.send(JSON.stringify({ type: "question", id: q.id, answers: [{ selected: "A" }] }));
	expect((await waitFor((m) => m.type === "rejected")).message).toMatch(/selected/);
	sock.send(JSON.stringify({ type: "question", id: q.id, answers: [{ selected: ["A", "Other"], other: "mine" }] }));
	await turn;
	expect(answers).toEqual([{ selected: ["A", "Other"], other: "mine" }]);
	expect(await waitFor((m) => m.type === "question-resolved")).toBeTruthy();
	sock.close();
});

test("btw streams side-chat events live without adding them to the replay", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "btw", role: "builder", text: "side?" }));
	expect(await waitFor((m) => m.type === "btw" && m.kind === "end")).toMatchObject({ role: "builder", stopReason: "end_turn" });
	expect(await waitFor((m) => m.type === "btw" && m.kind === "agent")).toMatchObject({ event: { type: "text", text: "ok" } });
	expect(session.history().some((e: { type: string }) => e.type === "btw")).toBe(false);
	sock.send(JSON.stringify({ type: "btwStop", role: "nobody" }));
	expect((await waitFor((m) => m.type === "rejected")).message).toMatch(/Unknown role "nobody"/);
	sock.send(JSON.stringify({ type: "btwStop", role: "builder" })); // idle: nothing to stop, the chat stays open
	sock.send(JSON.stringify({ type: "btwClose", role: "builder" }));
	expect(await waitFor((m) => m.type === "btw" && m.kind === "closed")).toEqual({ type: "btw", kind: "closed", role: "builder" });
	sock.close();
});

test("a socket that connects while a side chat is open receives its history on the replay", async () => {
	const first = await connect();
	first.sock.send(JSON.stringify({ type: "btw", role: "builder", text: "again?" }));
	await first.waitFor((m) => m.type === "btw" && m.kind === "end");
	first.sock.close();
	const { sock, msgs, waitFor } = await connect();
	await waitFor((m) => m.type === "sessions");
	expect(msgs.filter((m) => m.type === "btw")).toEqual([]);
	const replay = msgs.find((m) => m.type === "replay");
	expect(typeof replay.sessionId).toBe("string");
	expect(replay.btw).toEqual([
		{ type: "btw", kind: "user", role: "builder", text: "again?" },
		{ type: "btw", kind: "agent", role: "builder", event: { type: "text", text: "ok" } },
		{ type: "btw", kind: "end", role: "builder", stopReason: "end_turn" },
	]);
	sock.send(JSON.stringify({ type: "btwClose", role: "builder" }));
	await waitFor((m) => m.type === "btw" && m.kind === "closed");
	sock.close();
});

test("cancelSteer is validated and rejects a steer that is not queued", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "cancelSteer", role: "nobody", id: "s1" }));
	expect((await waitFor((m) => m.type === "rejected")).message).toMatch(/Unknown role "nobody"/);
	sock.send(JSON.stringify({ type: "cancelSteer", role: "builder", id: "s99" }));
	expect((await waitFor((m) => m.type === "rejected" && /already sent/.test(m.message))).message).toMatch(/already sent/);
	sock.close();
});

test("a server with a feedback store sends its entries on connect and on every new entry; one without sends none", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-feedback-"));
	const store = new FeedbackStore(join(dir, "feedback.jsonl"));
	const fbServer = startServer({ session, port: 0, token: "secret", feedback: store });
	try {
		const { sock, waitFor } = await connect(fbServer);
		expect(await waitFor((m) => m.type === "feedback")).toEqual({ type: "feedback", entries: [], path: store.path });
		const entry = store.add({ category: "bug", title: "Grep failed", details: "It timed out.", role: "builder", kind: "claude", model: "opus" });
		const live = await waitFor((m) => m.type === "feedback" && m.entries.length === 1);
		expect(live.entries).toEqual([entry]);
		sock.close();

		const plain = await connect();
		await plain.waitFor((m) => m.type === "state");
		await Bun.sleep(20);
		expect(plain.msgs.some((m) => m.type === "feedback")).toBe(false);
		plain.sock.close();
	} finally {
		fbServer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dismissFeedback dismisses and restores an entry for every client; bad ones are rejected", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-feedback-"));
	const store = new FeedbackStore(join(dir, "feedback.jsonl"));
	const entry = store.add({ category: "bug", title: "Grep failed", details: "It timed out.", role: "builder", kind: "claude", model: "opus" });
	const fbServer = startServer({ session, port: 0, token: "secret", feedback: store });
	try {
		const a = await connect(fbServer);
		const b = await connect(fbServer);
		await b.waitFor((m) => m.type === "feedback");
		a.sock.send(JSON.stringify({ type: "dismissFeedback", feedbackId: entry.id, dismissed: true }));
		const dismissed = await b.waitFor((m) => m.type === "feedback" && m.entries[0]?.dismissed);
		expect(dismissed.entries[0].dismissed).toBeString();
		a.sock.send(JSON.stringify({ type: "dismissFeedback", feedbackId: entry.id, dismissed: false }));
		// The list sent after the dismissed one, not the one sent on connect.
		const restored = await b.waitFor((m) => m.type === "feedback" && b.msgs.indexOf(m) > b.msgs.indexOf(dismissed));
		expect(restored.entries[0].dismissed).toBeUndefined();
		a.sock.send(JSON.stringify({ type: "dismissFeedback", feedbackId: "nope", dismissed: true }));
		expect((await a.waitFor((m) => m.type === "rejected")).message).toMatch(/No such feedback entry/);
		a.sock.send(JSON.stringify({ type: "dismissFeedback", feedbackId: entry.id, dismissed: "yes" }));
		expect(await a.waitFor((m) => m.type === "rejected" && a.msgs.filter((x) => x.type === "rejected").length === 2)).toBeTruthy();
		a.sock.close();
		b.sock.close();
	} finally {
		fbServer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveOutstanding resolves a block for every client; a malformed one is rejected", async () => {
	// The session's own builder: `builder` may by now be a /btw chat's backend (made for the builder role too).
	const main = (session as unknown as { backends: Record<string, FakeBackend> }).backends.builder!;
	main.replies = [async () => (main.opts!.outstandingQuestions!.submit({ question: "Tabs?", role: "builder" }), { text: "ok", stopReason: "end_turn" })];
	const a = await connect();
	const b = await connect();
	await session.chat("builder", "go");
	const block = await b.waitFor((m) => m.type === "outstanding-questions" && m.questions[0]?.question === "Tabs?");
	a.sock.send(JSON.stringify({ type: "resolveOutstanding", role: "builder", id: block.id, answered: "no" }));
	expect((await a.waitFor((m) => m.type === "rejected")).message).toMatch(/Bad request/);
	a.sock.send(JSON.stringify({ type: "resolveOutstanding", role: "builder", id: block.id, answered: false }));
	expect(await b.waitFor((m) => m.type === "outstanding-resolved")).toMatchObject({ type: "outstanding-resolved", role: "builder", id: block.id, answered: false });
	a.sock.close();
	b.sock.close();
});

test("setLoop turns the session's Loop switch on or off for every client and rejects a non-boolean", async () => {
	const a = await connect();
	const b = await connect();
	try {
		await a.waitFor((m) => m.type === "state");
		a.sock.send(JSON.stringify({ type: "setLoop", on: false }));
		expect(await b.waitFor((m) => m.type === "state" && m.state.loopEnabled === false)).toBeTruthy();
		expect(session.snapshot().loopEnabled).toBe(false);
		a.sock.send(JSON.stringify({ type: "setLoop", on: 1 }));
		expect(await a.waitFor((m) => m.type === "rejected" && m.message.includes("setLoop"))).toBeTruthy();
		expect(session.snapshot().loopEnabled).toBe(false);
	} finally {
		session.setLoopEnabled(true);
		a.sock.close();
		b.sock.close();
	}
});

test("enableRemote: a server started without remote accepts the proxy's name once enabled", async () => {
	const later = startServer({ session, port: 0, token: "secret", webDir });
	try {
		const p = later.port;
		const name = `mac.example.ts.net:${p}`;
		const get = () => fetch(`http://127.0.0.1:${p}/ws?token=secret`, { headers: upgradeHeaders({ Host: name, Origin: `https://${name}` }) });
		expect(later.remoteUrl).toBeUndefined();
		expect((await get()).status).toBe(403);
		expect(() => later.enableRemote("a.b; script-src *")).toThrow();
		expect(later.remoteUrl).toBeUndefined();
		later.enableRemote("Mac.Example.ts.net");
		expect(later.remoteUrl).toBe(`https://${name}/?token=secret`);
		expect((await get()).status).toBe(101);
		const page = await fetch(`http://127.0.0.1:${p}/`, { headers: { Host: name } });
		expect(page.headers.get("content-security-policy")).toContain(`wss://${name}`);
	} finally {
		later.stop();
	}
});

test("remoteControl: enableRemote/disableRemote drive it, pages follow its events, and stop() leaves it active", async () => {
	let exit!: () => void;
	const tailnet: Tailnet = {
		hostname: "mac.example.ts.net",
		serve: async () => ({ stop: () => exit(), exited: new Promise<number>((r) => (exit = () => r(0))) }),
	};
	const rc = new RemoteControl({ find: async () => tailnet });
	const srv = startServer({ session, port: 0, token: "secret", remoteControl: rc });
	try {
		const { sock, waitFor } = await connect(srv);
		sock.send(JSON.stringify({ type: "enableRemote", id: "e1" }));
		const url = `https://mac.example.ts.net:${srv.port}/?token=secret`;
		expect((await waitFor((m) => m.type === "remoteEnabled" && m.id === "e1")).url).toBe(url);
		expect((await waitFor((m) => m.type === "remote" && m.url !== undefined)).url).toBe(url);
		expect(srv.remoteUrl).toBe(url);
		sock.send(JSON.stringify({ type: "disableRemote", id: "d1" }));
		expect((await waitFor((m) => m.type === "remoteDisabled" && m.id === "d1")).error).toBeUndefined();
		await waitFor((m) => m.type === "remote" && m.url === undefined);
		expect(rc.active).toBe(false);
		sock.send(JSON.stringify({ type: "enableRemote", id: "e2" }));
		await waitFor((m) => m.type === "remoteEnabled" && m.id === "e2");
		sock.close();
		srv.stop();
		expect(rc.active).toBe(true);
	} finally {
		srv.stop();
		await rc.stop();
	}
});

test("remoteControl: an unexpected exit shows pages a stopped state until it is enabled again", async () => {
	let exit!: () => void;
	const tailnet: Tailnet = {
		hostname: "mac.example.ts.net",
		serve: async () => ({ stop: () => exit(), exited: new Promise<number>((r) => (exit = () => r(1))) }),
	};
	const rc = new RemoteControl({ find: async () => tailnet });
	const srv = startServer({ session, port: 0, token: "secret", remoteControl: rc });
	try {
		const { sock, msgs, waitFor } = await connect(srv);
		sock.send(JSON.stringify({ type: "enableRemote", id: "e1" }));
		await waitFor((m) => m.type === "remoteEnabled" && m.id === "e1");
		await waitFor((m) => m.type === "remote" && m.url !== undefined);
		exit();
		expect(await waitFor((m) => m.type === "remote" && m.stopped === true)).toEqual({ type: "remote", stopped: true });
		const late = await connect(srv);
		expect(await late.waitFor((m) => m.type === "remote")).toEqual({ type: "remote", stopped: true });
		late.sock.close();
		const since = (n: number) => (m: any) => msgs.indexOf(m) >= n;
		let n = msgs.length;
		sock.send(JSON.stringify({ type: "enableRemote", id: "e2" }));
		expect(await waitFor((m) => since(n)(m) && m.type === "remote")).toEqual({ type: "remote", url: srv.remoteUrl });
		// /rc off after another unexpected exit clears the stopped state, though there was no proxy left to stop.
		n = msgs.length;
		exit();
		await waitFor((m) => since(n)(m) && m.type === "remote" && m.stopped === true);
		n = msgs.length;
		sock.send(JSON.stringify({ type: "disableRemote", id: "d1" }));
		expect((await waitFor((m) => m.type === "remoteDisabled" && m.id === "d1")).error).toBeUndefined();
		expect(await waitFor((m) => since(n)(m) && m.type === "remote")).toEqual({ type: "remote" });
		const after = await connect(srv);
		await Bun.sleep(50);
		expect(after.msgs.some((m) => m.type === "remote")).toBe(false);
		after.sock.close();
		sock.close();
	} finally {
		srv.stop();
		await rc.stop();
	}
});

test("setRemoteLive: pages get the remote URL on connect and when it changes", async () => {
	const later = startServer({ session, port: 0, token: "secret", webDir });
	const sock = new WebSocket(`ws://${later.host}:${later.port}/ws?token=secret`, { headers: { Origin: `http://${later.host}:${later.port}` } } as unknown as string[]);
	const got: { type: string; url?: string }[] = [];
	const next = () => new Promise<{ type: string; url?: string }>((resolve) => {
		const check = () => {
			const i = got.findIndex((m) => m.type === "remote");
			if (i >= 0) return resolve(got.splice(i, 1)[0]!);
			setTimeout(check, 5);
		};
		check();
	});
	sock.onmessage = (e) => got.push(JSON.parse(String(e.data)));
	try {
		await new Promise((r) => (sock.onopen = r));
		later.enableRemote("mac.example.ts.net");
		later.setRemoteLive(true);
		expect(await next()).toEqual({ type: "remote", url: later.remoteUrl });
		later.setRemoteLive(false);
		expect(await next()).toEqual({ type: "remote" });
		later.setRemoteLive(true);
		await next();
		const ws2 = new WebSocket(`ws://${later.host}:${later.port}/ws?token=secret`, { headers: { Origin: `http://${later.host}:${later.port}` } } as unknown as string[]);
		const first = await new Promise<{ type: string; url?: string }[]>((resolve) => {
			const msgs: { type: string; url?: string }[] = [];
			ws2.onmessage = (e) => {
				msgs.push(JSON.parse(String(e.data)));
				if (msgs.some((m) => m.type === "remote")) resolve(msgs);
			};
		});
		ws2.close();
		expect(first.find((m) => m.type === "remote")).toEqual({ type: "remote", url: later.remoteUrl });
	} finally {
		sock.close();
		later.stop();
	}
});

/** A fake ntfy server: records the publishes it gets and answers with `status`. */
function fakeNtfy(status = 200) {
	const got: { path: string; body: any }[] = [];
	const srv = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			got.push({ path: new URL(req.url).pathname, body: await req.json() });
			return status === 200 ? Response.json({ id: "x" }) : Response.json({ error: "forbidden" }, { status });
		},
	});
	return { got, srv, url: `http://127.0.0.1:${srv.port}/my-topic` };
}

function ntfyServer(ntfyUrl: string, extra: Partial<Parameters<typeof startServer>[0]> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ntfy-srv-"));
	const settings = new SettingsStore(join(dir, "settings.json"));
	settings.update({ ntfyUrl });
	const s = new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (spec) => ({ kind: spec.split(":")[0] as BackendKind, model: spec.split(":")[1]! }),
		cwd: "/tmp",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const srv = startServer({ session: s, port: 0, token: "secret", settings, ...extra });
	const emit = (e: unknown) => (s as unknown as { emit(e: unknown): void }).emit(e);
	return { s, srv, emit, settings, cleanup: () => (srv.stop(), rmSync(dir, { recursive: true, force: true })) };
}

test("ntfy: events publish only while no page is active", async () => {
	const fake = fakeNtfy();
	const t = ntfyServer(fake.url);
	try {
		const c = await connect(t.srv);
		t.emit({ type: "permission", id: "p1", role: "builder", tool: "Bash", summary: "ls" });
		t.emit({ type: "loop-end", rounds: 2, stopped: "no-suggestions" });
		t.emit({ type: "turn-end", role: "builder", stopReason: "end_turn" });
		await Bun.sleep(100);
		expect(fake.got.map((g) => g.path)).toEqual(["/", "/", "/"]);
		const [perm, loop, turn] = fake.got.map((g) => g.body);
		expect(perm).toMatchObject({ topic: "my-topic", title: "Builder needs you", priority: 4 });
		expect(perm.message).toContain("Permission: Bash");
		expect(perm.click).toBeUndefined();
		expect(loop).toMatchObject({ title: "Task done", priority: 3 });
		expect(turn.title).toBe("Builder finished");

		c.sock.send(JSON.stringify({ type: "active", active: true }));
		await Bun.sleep(50);
		t.emit({ type: "permission", id: "p2", role: "builder", tool: "Bash", summary: "ls" });
		await Bun.sleep(50);
		expect(fake.got).toHaveLength(3);

		c.sock.send(JSON.stringify({ type: "active", active: false }));
		await Bun.sleep(50);
		t.emit({ type: "permission", id: "p3", role: "builder", tool: "Bash", summary: "ls" });
		await Bun.sleep(50);
		expect(fake.got).toHaveLength(4);

		c.sock.send(JSON.stringify({ type: "active", active: true }));
		await Bun.sleep(50);
		c.sock.close();
		await Bun.sleep(100);
		t.emit({ type: "permission", id: "p4", role: "builder", tool: "Bash", summary: "ls" });
		await Bun.sleep(50);
		expect(fake.got).toHaveLength(5);
	} finally {
		t.cleanup();
		fake.srv.stop(true);
	}
});

test("ntfy: an agent's notify event publishes with the bell tag, normal priority and its own title and message", async () => {
	const fake = fakeNtfy();
	const t = ntfyServer(fake.url);
	try {
		t.emit({ type: "agent", role: "builder", event: { type: "notify", message: "Deploy needs a look", title: "Blocked" } });
		t.emit({ type: "agent", role: "builder", event: { type: "notify", message: "No title" } });
		await Bun.sleep(100);
		expect(fake.got).toHaveLength(2);
		expect(fake.got[0]!.body).toMatchObject({ topic: "my-topic", title: "Blocked", priority: 3, tags: ["bell"] });
		expect(fake.got[0]!.body.message).toContain("Deploy needs a look");
		expect(fake.got[1]!.body).toMatchObject({ title: "Builder notification", priority: 3, tags: ["bell"] });
	} finally {
		t.cleanup();
		fake.srv.stop(true);
	}
});

test("ntfy: the host's notification text words the message; its kind sets priority and tags; undefined sends nothing", async () => {
	const fake = fakeNtfy();
	const t = ntfyServer(fake.url, {
		notification: (e) => {
			if (e.type === "turn-end") return { title: "Tutor replied", detail: "Your tutor is waiting for your answer.", kind: "done" };
			if (e.type === "question") return { title: "Your tutor asks", detail: "Has a question", kind: "urgent" };
			if (e.type === "loop-end") throw new Error("host bug");
			return undefined;
		},
	});
	try {
		t.emit({ type: "turn-end", role: "builder", stopReason: "end_turn" });
		t.emit({ type: "question", id: "q1", role: "builder", questions: [] });
		t.emit({ type: "loop-end", rounds: 1, stopped: "no-suggestions" });
		t.emit({ type: "permission", id: "p1", role: "builder", tool: "Bash", summary: "ls" });
		await Bun.sleep(100);
		expect(fake.got).toHaveLength(2);
		expect(fake.got[0]!.body).toMatchObject({ title: "Tutor replied", message: "Your tutor is waiting for your answer.", priority: 3, tags: ["white_check_mark"] });
		expect(fake.got[1]!.body).toMatchObject({ title: "Your tutor asks", priority: 4, tags: ["warning"] });
	} finally {
		t.cleanup();
		fake.srv.stop(true);
	}
});

test("ntfy: only the first line of a long task is sent, and click needs remote control", async () => {
	const fake = fakeNtfy();
	const t = ntfyServer(fake.url, { remote: { hostname: "mac.example.ts.net" } });
	try {
		(t.s as unknown as { lastTask: string }).lastTask = `${"x".repeat(300)}\nsecond line`;
		t.emit({ type: "loop-end", rounds: 1, stopped: "no-suggestions" });
		await Bun.sleep(100);
		const lines = fake.got[0]!.body.message.split("\n");
		expect(lines).toHaveLength(2);
		expect([...lines[0]].length).toBeLessThanOrEqual(120);
		expect(fake.got[0]!.body.message).not.toContain("second line");
		expect(fake.got[0]!.body.click).toMatch(/^https:\/\/mac\.example\.ts\.net.*\?token=secret&session=/);
		// Once tailscale serve stops, the link would be dead: it is left out.
		t.srv.setRemoteLive(false);
		t.emit({ type: "loop-end", rounds: 1, stopped: "no-suggestions" });
		await Bun.sleep(100);
		expect(fake.got).toHaveLength(2);
		expect(fake.got[1]!.body.click).toBeUndefined();
	} finally {
		t.cleanup();
		fake.srv.stop(true);
	}
});

for (const [appName, name] of [["sec-ouroboros", "sec-ouroboros"], ["  ", "Ouroboros"]] as const) {
	test(`ntfyTest names the app by appName (${JSON.stringify(appName)} → ${name})`, async () => {
		const ok = fakeNtfy();
		const t = ntfyServer(ok.url, { appName });
		try {
			const c = await connect(t.srv);
			c.sock.send(JSON.stringify({ type: "ntfyTest", id: "t1" }));
			expect((await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t1")).error).toBeUndefined();
			expect(ok.got[0]!.body).toMatchObject({ title: `${name} test`, message: `Notifications from ${name} will arrive here.` });
			c.sock.close();
		} finally {
			t.cleanup();
			ok.srv.stop(true);
		}
	});
}

test("ntfyTest replies with success or the reason it failed; invalid settings are rejected", async () => {
	const ok = fakeNtfy();
	const denied = fakeNtfy(403);
	const t = ntfyServer(ok.url);
	try {
		const c = await connect(t.srv);
		c.sock.send(JSON.stringify({ type: "ntfyTest", id: "t1" }));
		const r1 = await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t1");
		expect(r1.error).toBeUndefined();
		expect(ok.got[0]!.body).toMatchObject({ title: "Ouroboros test", message: "Notifications from Ouroboros will arrive here." });

		t.settings.update({ ntfyUrl: denied.url });
		c.sock.send(JSON.stringify({ type: "ntfyTest", id: "t2" }));
		expect((await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t2")).error).toContain("403");

		t.settings.update({ ntfyUrl: "" });
		c.sock.send(JSON.stringify({ type: "ntfyTest", id: "t3" }));
		expect((await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t3")).error).toBe("Set an ntfy topic URL first.");

		// The fields as typed are tested, whatever is saved; they are validated like setSettings.
		c.sock.send(JSON.stringify({ type: "ntfyTest", url: ` ${ok.url} `, token: "", id: "t5" }));
		expect((await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t5")).error).toBeUndefined();
		expect(ok.got).toHaveLength(2);
		c.sock.send(JSON.stringify({ type: "ntfyTest", url: "ftp://x/y", id: "t6" }));
		expect((await c.waitFor((m) => m.type === "ntfyTested" && m.id === "t6")).error).toContain("http");

		c.sock.send(JSON.stringify({ type: "setSettings", settings: { ntfyUrl: "ftp://x/y" }, id: "t4" }));
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "t4")).message).toContain("http");
		expect(t.settings.get().ntfyUrl).toBe("");
		c.sock.close();
	} finally {
		t.cleanup();
		ok.srv.stop(true);
		denied.srv.stop(true);
	}
});

test("ntfyTest is rejected without settings", async () => {
	const c = await connect();
	c.sock.send(JSON.stringify({ type: "ntfyTest", id: "x" }));
	expect((await c.waitFor((m) => m.type === "rejected" && m.id === "x")).message).toBe("Settings are not available.");
	c.sock.close();
});

test("setResearch from a client toggles research mode; a non-boolean `on` is rejected", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "setResearch", on: "yes", id: "res-bad" }));
	expect((await waitFor((m) => m.type === "rejected" && m.id === "res-bad")).message).toMatch(/boolean `on`/);
	sock.send(JSON.stringify({ type: "setResearch", on: true }));
	expect(await waitFor((m) => m.type === "state" && m.state.research === true)).toBeTruthy();
	sock.send(JSON.stringify({ type: "setResearch", on: false }));
	expect(await waitFor((m) => m.type === "state" && m.state.research === false)).toBeTruthy();
	sock.close();
});

test("with an updater the page gets its status on connect, checkUpdate runs a check and status changes are broadcast", async () => {
	let calls = 0;
	const fetchFn = (async () => {
		calls++;
		return Response.json({ tag_name: "v2.0.0", html_url: "https://example.test/r", assets: [] });
	}) as unknown as typeof fetch;
	const updater = new Updater({ repo: "o/app", asset: "app", mode: "binary", current: "1.0.0", restart: async () => {}, fetch: fetchFn });
	const srv = startServer({ session, port: 0, token: "secret", updater });
	try {
		const a = await connect(srv);
		const b = await connect(srv);
		const first = await a.waitFor((m) => m.type === "update");
		expect(first.status).toMatchObject({ current: "1.0.0", mode: "binary" });
		a.sock.send(JSON.stringify({ type: "checkUpdate", id: "c1" }));
		await a.waitFor((m) => m.type === "update" && m.status.available?.version === "2.0.0");
		await b.waitFor((m) => m.type === "update" && m.status.available?.version === "2.0.0");
		expect(calls).toBe(1);
		expect(a.msgs.some((m) => m.type === "rejected")).toBe(false);
		// Nothing is installable: the failure reaches the page as a rejection.
		a.sock.send(JSON.stringify({ type: "installUpdate", id: "i1" }));
		const rej = await a.waitFor((m) => m.type === "rejected" && m.id === "i1");
		expect(rej).toBeDefined();
		a.sock.close();
		b.sock.close();
	} finally {
		srv.stop();
	}
	// Stopped: the server no longer listens to the updater.
	await updater.check();
	expect(calls).toBe(2);
});

test("without an updater checkUpdate is rejected as unknown", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "checkUpdate", id: "u1" }));
	const rej = await waitFor((m) => m.type === "rejected" && m.id === "u1");
	sock.close();
	expect(rej.message).toContain("Unknown message type");
});

test("rename from a client sets the session title; a non-string `title` is rejected", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "rename", title: 5, id: "rename-bad" }));
	expect((await waitFor((m) => m.type === "rejected" && m.id === "rename-bad")).message).toMatch(/string `title`/);
	sock.send(JSON.stringify({ type: "rename", title: "Renamed" }));
	expect(await waitFor((m) => m.type === "state" && m.state.title === "Renamed")).toBeTruthy();
	sock.close();
});

test("setYolo from a client toggles YOLO for the session; a non-boolean `on` is rejected", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "setYolo", on: "yes", id: "yolo-bad" }));
	expect((await waitFor((m) => m.type === "rejected" && m.id === "yolo-bad")).message).toMatch(/boolean `on`/);
	sock.send(JSON.stringify({ type: "setYolo", on: true }));
	expect(await waitFor((m) => m.type === "state" && m.state.yolo === true)).toBeTruthy();
	sock.send(JSON.stringify({ type: "setYolo", on: false }));
	expect(await waitFor((m) => m.type === "state" && m.state.yolo === false)).toBeTruthy();
	sock.close();
});

test("a refused extension fails startServer before the port is bound", async () => {
	// A free port, found by binding and releasing it.
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
	const port = probe.port!;
	await probe.stop(true);
	expect(() => startServer({ session, port, extensions: [() => ({ name: "not/one/segment" })] })).toThrow('Invalid extension name "not/one/segment"');
	// Nothing is left listening: the same port binds again at once.
	const again = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
	expect(again.port).toBe(port);
	await again.stop(true);
});

test("a loop message passes its passes on, and bad ones are refused", async () => {
	const { sock, msgs, waitFor } = await connect();
	await waitFor((m) => m.type === "state");
	const refused = async (message: object, error: RegExp) => {
		const before = msgs.length;
		sock.send(JSON.stringify({ type: "loop", ...message }));
		const found = () => msgs.slice(before).find((m) => m.type === "rejected" && error.test(m.message));
		for (let i = 0; i < 100 && !found(); i++) await Bun.sleep(10);
		expect(found()).toBeDefined();
	};
	for (const passes of [0, 21, 1.5, "3", null]) await refused({ task: "t", passes }, /Passes must be/);
	await refused({ passes: 2 }, /needs a task/);
	for (const passes of [0, 21, 1.5, "3", null]) await refused({ review: "focus", passes }, /Passes must be/);
	sock.send(JSON.stringify({ type: "loop", review: "review me", passes: 2 }));
	expect(await waitFor((m) => m.type === "loop-end" && m.passes !== undefined)).toBeTruthy();
	for (let i = 0; i < 100 && session.snapshot().busy; i++) await Bun.sleep(10);
	const seen = msgs.length;
	sock.send(JSON.stringify({ type: "loop", task: "repeat me", passes: 2 }));
	// The shared session's fakes can't rewind, so its user event carries no passes: the loop-end shows them.
	// waitFor would find the review's loop-end again, so look only past it.
	const taskEnd = () => msgs.slice(seen).find((m) => m.type === "loop-end");
	for (let i = 0; i < 100 && !taskEnd(); i++) await Bun.sleep(10);
	expect(taskEnd()).toMatchObject({ passes: 2 });
	for (let i = 0; i < 100 && session.snapshot().busy; i++) await Bun.sleep(10);
	sock.close();
});
