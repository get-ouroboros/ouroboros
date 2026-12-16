import { expect, test } from "bun:test";
import { formatCsp, randomLocalhost, startServer, type CspDirectives, type ExtensionClient, type ExtensionHandlers } from "../src/server.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@get-ouroboros/ouroboros-core";
import { SessionManager } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const launch = (handlers: ExtensionHandlers, extra: Partial<Parameters<typeof startServer>[0]> = {}) => {
	const sessions = new SessionManager();
	sessions.add("main", () => newSession());
	const srv = startServer({ sessions, port: 0, host: randomLocalhost(), extensions: [() => handlers], ...extra });
	const open = async () => {
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=${srv.token}`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		return { sock, msgs, waitFor, send: (m: object) => sock.send(JSON.stringify(m)) };
	};
	return { srv, sessions, open };
};

test("an extension gets unknown messages in order, before onMessage, and replies with the request id", async () => {
	const seen: string[] = [];
	const clients = new Set<ExtensionClient>();
	const t = launch({
		onMessage(m, c) {
			clients.add(c);
			if (m.type === "xping") {
				seen.push(`ext:${m.n}`);
				c.reply({ type: "xpong", sessionId: c.sessionId });
				return true;
			}
			if (m.type === "xboom") throw new Error("boom");
			return false;
		},
	}, { onMessage: (m) => (seen.push(`app:${m.type}`), m.type === "app") });
	try {
		const c = await t.open();
		for (let n = 0; n < 3; n++) c.send({ type: "xping", n, id: `r${n}` });
		c.send({ type: "app" });
		c.send({ type: "xboom", id: "b" });
		const pong = await c.waitFor((m) => m.type === "xpong" && m.id === "r2");
		expect(pong.sessionId).toBe("main");
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "b")).message).toBe("boom");
		expect(seen).toEqual(["ext:0", "ext:1", "ext:2", "app:app"]);
		expect(clients.size).toBe(1);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("without extensions a term message is an unknown type", async () => {
	const t = launch({});
	const bare = startServer({ sessions: t.sessions, port: 0, host: randomLocalhost(), token: "s" });
	try {
		const sock = new WebSocket(`ws://${bare.host}:${bare.port}/ws?token=s`, { headers: { Origin: `http://${bare.host}:${bare.port}` } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		sock.send(JSON.stringify({ type: "termOpen", cols: 80, rows: 24 }));
		for (let i = 0; i < 300 && !msgs.some((m) => m.type === "rejected"); i++) await Bun.sleep(10);
		expect(msgs.find((m) => m.type === "rejected").message).toContain('Unknown message type "termOpen"');
		sock.close();
	} finally {
		bare.stop();
		t.srv.stop();
	}
});

const wait = async (pred: () => boolean) => {
	for (let i = 0; i < 300 && !pred(); i++) await Bun.sleep(10);
};

test("connect, disconnect, topics, session removal and stop reach the extension", async () => {
	const log: string[] = [];
	let host!: { publish(t: string, m: unknown): void };
	const sessions = new SessionManager();
	sessions.add("main", () => newSession());
	const other = sessions.add("other", () => newSession("/var"));
	const srv = startServer({
		sessions,
		port: 0,
		host: randomLocalhost(),
		token: "s",
		extensions: [(h) => {
			host = h;
			return {
				onConnect: (c) => {
					log.push("connect");
					c.subscribe("t");
					c.send({ type: "hello" });
				},
				onDisconnect: () => void log.push("disconnect"),
				onSessionRemoved: (e) => void log.push(`removed:${e.id}:${e.cwd}:${e.owner}`),
				stop: () => void log.push("stop"),
			};
		}],
	});
	const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=s`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	await wait(() => msgs.some((m) => m.type === "hello"));
	host.publish("t", { type: "topical" });
	host.publish("nobody", { type: "unheard" });
	await wait(() => msgs.some((m) => m.type === "topical"));
	expect(msgs.some((m) => m.type === "unheard")).toBe(false);
	await sessions.close(other.id);
	expect(log).toContain("removed:other:/var:undefined");
	sock.close();
	await wait(() => log.includes("disconnect"));
	srv.stop();
	expect(log).toEqual(["connect", "removed:other:/var:undefined", "disconnect", "stop"]);
});

const get = (srv: { host: string; port: number | undefined }, path: string, init: RequestInit = {}) =>
	fetch(`http://127.0.0.1:${srv.port}${path}`, { ...init, headers: { Host: `${srv.host}:${srv.port}`, ...(init.headers as object) } });

test("an extension route gets the request with a valid token and a 401 without", async () => {
	const seen: any[] = [];
	const t = launch({
		name: "my-ext",
		onRequest(req, url, client) {
			seen.push({ method: req.method, path: url.pathname, q: url.searchParams.get("q"), client });
			return new Response("hi", { status: 201 });
		},
	});
	try {
		const ok = await get(t.srv, `/ext/my-ext/a/b?q=1&token=${t.srv.token}`, { method: "POST" });
		expect(ok.status).toBe(201);
		expect(await ok.text()).toBe("hi");
		expect((await get(t.srv, `/ext/my-ext?token=${t.srv.token}`)).status).toBe(201);
		expect((await get(t.srv, "/ext/my-ext/a")).status).toBe(401);
		expect((await get(t.srv, "/ext/my-ext/a?token=nope")).status).toBe(401);
		expect(seen.length).toBe(2);
		expect(seen[0]).toEqual({ method: "POST", path: "/ext/my-ext/a/b", q: "1", client: {} });
		expect(seen[1].path).toBe("/ext/my-ext");
	} finally {
		t.srv.stop();
	}
});

test("an extension route gets the principal from authenticate", async () => {
	const seen: any[] = [];
	const t = launch({ name: "x", onRequest: (_r, _u, c) => (seen.push(c.principal), new Response("ok")) }, { authenticate: (req) => req.headers.get("x-user") ?? undefined });
	try {
		expect((await get(t.srv, "/ext/x/", { headers: { "x-user": "ann" } })).status).toBe(200);
		expect((await get(t.srv, "/ext/x/")).status).toBe(401);
		expect(seen).toEqual(["ann"]);
	} finally {
		t.srv.stop();
	}
});

test("an extension route answers 404 for undefined or an unknown name, and 500 for a throw", async () => {
	const t = launch({
		name: "e",
		onRequest(_r, url) {
			if (url.pathname === "/ext/e/boom") throw new Error("secret detail");
			if (url.pathname === "/ext/e/async") return Promise.reject(new Error("secret detail"));
			return undefined;
		},
	});
	try {
		const tk = `?token=${t.srv.token}`;
		expect((await get(t.srv, `/ext/e/none${tk}`)).status).toBe(404);
		const boom = await get(t.srv, `/ext/e/boom${tk}`);
		expect(boom.status).toBe(500);
		expect(await boom.text()).not.toContain("secret");
		expect((await get(t.srv, `/ext/e/async${tk}`)).status).toBe(500);
		expect((await get(t.srv, `/ext/other/x${tk}`)).status).toBe(404);
		expect((await get(t.srv, `/ext/${tk}`)).status).toBe(404);
	} finally {
		t.srv.stop();
	}
});

test("startServer throws on an invalid, duplicate or missing extension name", () => {
	const onRequest = () => undefined;
	const make = (...hs: ExtensionHandlers[]) => () => {
		const sessions = new SessionManager();
		sessions.add("main", () => newSession());
		return startServer({ sessions, port: 0, host: randomLocalhost(), extensions: hs.map((h) => () => h) });
	};
	expect(make({ onRequest })).toThrow(/needs a name/);
	for (const name of ["", "a/b", "../x", "-a", "a b", "a.b"]) expect(make({ name, onRequest })).toThrow(/Invalid extension name/);
	expect(make({ name: "a", onRequest }, { name: "a", onRequest })).toThrow(/Duplicate/);
	const ok = make({ name: "a", onRequest }, { name: "b", onRequest }, { name: "a" })();
	ok.stop();
});

test("contentSecurityPolicy rewrites the page policy; the default stays without it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	writeFileSync(join(dir, "index.html"), "<html><head><title>x</title></head><body></body></html>");
	try {
		const plain = launch({}, { webDir: dir });
		try {
			const csp = (await get(plain.srv, "/")).headers.get("content-security-policy")!;
			expect(csp).toStartWith("default-src 'self'; script-src 'self'; ");
			expect(csp).not.toContain("wasm-unsafe-eval");
		} finally {
			plain.srv.stop();
		}
		let seen: CspDirectives | undefined;
		const custom = launch({}, {
			webDir: dir,
			contentSecurityPolicy: (d) => ((seen = d), { ...d, "script-src": [...d["script-src"]!, "'wasm-unsafe-eval'"], "upgrade-insecure-requests": [] }),
		});
		try {
			const csp = (await get(custom.srv, "/")).headers.get("content-security-policy")!;
			expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
			expect(csp).toEndWith("; upgrade-insecure-requests");
			expect(seen!["connect-src"]!.some((s) => s.startsWith("ws://"))).toBe(true);
		} finally {
			custom.srv.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatCsp refuses tokens that would break out of a directive", () => {
	expect(formatCsp({ "img-src": ["'self'", "data:"] })).toBe("img-src 'self' data:");
	for (const bad of ["a;b", "a b", "a,b", "a\nb", ""]) expect(() => formatCsp({ "img-src": [bad] })).toThrow(/Invalid Content-Security-Policy/);
});

test("an extension route refuses another Origin and accepts its own or none", async () => {
	let calls = 0;
	const t = launch({ name: "x", onRequest: () => (calls++, new Response("ok")) });
	try {
		const path = `/ext/x/a?token=${t.srv.token}`;
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
		expect((await get(t.srv, "/t/%E0%A4%A/ext/x/a", { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: `http://${t.srv.host}:${t.srv.port}` } })).status).toBe(200);
		expect((await get(t.srv, path)).status).toBe(200);
		expect(calls).toBe(2);
	} finally {
		t.srv.stop();
	}
});

test("a bad contentSecurityPolicy answers a generic 500, and missing assets stay 404", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	writeFileSync(join(dir, "index.html"), "<html><head><title>x</title></head><body></body></html>");
	try {
		for (const contentSecurityPolicy of [(d: CspDirectives) => ({ ...d, "img-src": ["bad; value"] }), () => { throw new Error("secret"); }]) {
			const t = launch({}, { webDir: dir, contentSecurityPolicy });
			try {
				const res = await get(t.srv, "/");
				expect(res.status).toBe(500);
				expect(await res.text()).toBe("Internal error\n");
				expect((await get(t.srv, "/assets/missing.js")).status).toBe(404);
			} finally {
				t.srv.stop();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pageHeaders adds, removes and sees the defaults of the page's responses", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	writeFileSync(join(dir, "index.html"), "<html><head><title>x</title></head><body></body></html>");
	mkdirSync(join(dir, "assets"));
	writeFileSync(join(dir, "assets", "a.js"), "export {};");
	try {
		const plain = launch({}, { webDir: dir });
		try {
			const res = await get(plain.srv, "/");
			expect(res.headers.get("cross-origin-opener-policy")).toBeNull();
			expect(res.headers.get("cache-control")).toBe("no-store");
		} finally {
			plain.srv.stop();
		}
		const seen: { headers: Record<string, string>; file: string }[] = [];
		const t = launch({}, {
			webDir: dir,
			appName: "App",
			pageHeaders: (h, file) => (seen.push({ headers: { ...h }, file }), { ...h, "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }),
		});
		try {
			for (const path of ["/", "/assets/a.js"]) {
				const res = await get(t.srv, path);
				expect(res.status).toBe(200);
				expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
				expect(res.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
				expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			}
			expect(seen.map((s) => s.file)).toEqual(["index.html", "assets/a.js"]);
			expect(seen[0]!.headers["Content-Security-Policy"]).toStartWith("default-src 'self'; ");
			expect(seen[0]!.headers["Cache-Control"]).toBe("no-store");
			expect(seen[0]!.headers["Content-Type"]).toBe("text/html; charset=utf-8");
			expect(seen[1]!.headers["Content-Type"]).toBeUndefined();
			expect((await get(t.srv, "/assets/missing.js")).status).toBe(404);
			expect(seen).toHaveLength(2);
		} finally {
			t.srv.stop();
		}
		const removing = launch({}, { webDir: dir, pageHeaders: (h) => Object.fromEntries(Object.entries(h).filter(([k]) => k !== "Cache-Control")) });
		try {
			const res = await get(removing.srv, "/");
			expect(res.headers.get("cache-control")).toBeNull();
			expect(res.headers.get("content-security-policy")).not.toBeNull();
		} finally {
			removing.srv.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bad pageHeaders answers a generic 500, and missing assets stay 404", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-web-"));
	writeFileSync(join(dir, "index.html"), "<html><head><title>x</title></head><body></body></html>");
	try {
		const bad: ((h: Record<string, string>) => Record<string, string>)[] = [
			() => { throw new Error("secret"); },
			(h) => ({ ...h, "Bad Name": "x" }),
			(h) => ({ ...h, "X-Bad": "a\nb" }),
		];
		for (const pageHeaders of bad) {
			const t = launch({}, { webDir: dir, pageHeaders });
			try {
				const res = await get(t.srv, "/");
				expect(res.status).toBe(500);
				expect(await res.text()).toBe("Internal error\n");
				expect((await get(t.srv, "/assets/missing.js")).status).toBe(404);
			} finally {
				t.srv.stop();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed startup stops the server and every extension even when a stop throws", () => {
	let stopped = 0;
	const sessions = new SessionManager();
	sessions.add("main", () => newSession());
	const thrower = () => ({ stop() { stopped++; throw new Error("stop failed"); } });
	const counter = () => ({ stop() { stopped++; } });
	const bad = () => ({ name: "a b" });
	expect(() => startServer({ sessions, port: 0, host: randomLocalhost(), extensions: [thrower, counter, bad] })).toThrow(/Invalid extension name/);
	expect(stopped).toBe(2);
});

test("an extension route accepts the token as a path prefix and hands onRequest the stripped URL", async () => {
	const seen: any[] = [];
	const t = launch({ name: "x", onRequest: (req, url) => (seen.push({ path: url.pathname, q: url.searchParams.get("q"), reqUrl: req.url }), new Response("ok")) });
	try {
		const tok = t.srv.token;
		expect((await get(t.srv, `/t/${tok}/ext/x/a/b?q=1`)).status).toBe(200);
		expect((await get(t.srv, `/t/${tok}/ext/x`)).status).toBe(200);
		expect(seen[0].path).toBe("/ext/x/a/b");
		expect(seen[0].q).toBe("1");
		expect(seen[0].reqUrl).toContain(`/t/${tok}/ext/x/a/b`);
		expect(seen[1].path).toBe("/ext/x");
		// Wrong or malformed path token: 401; unknown name: 404; the web UI is not served under the prefix.
		expect((await get(t.srv, "/t/nope/ext/x/a")).status).toBe(401);
		expect((await get(t.srv, "/t/%E0%A4%A/ext/x/a")).status).toBe(401);
		expect((await get(t.srv, `/t/${tok}/ext/other/a`)).status).toBe(404);
		// A malformed path token is no token: the name check (404) and the query token still apply.
		expect((await get(t.srv, "/t/%E0%A4%A/ext/other/a")).status).toBe(404);
		expect((await get(t.srv, `/t/%E0%A4%A/ext/x/a?token=${tok}`)).status).toBe(200);
		expect((await get(t.srv, `/t/${tok}/index.html`)).status).toBe(404);
		expect((await get(t.srv, `/t/${tok}`)).status).toBe(404);
		expect((await get(t.srv, `/t/${tok}/`)).status).toBe(404);
		expect(seen.length).toBe(3);
	} finally {
		t.srv.stop();
	}
});

test("a path-prefixed extension route still refuses another Origin", async () => {
	let calls = 0;
	const t = launch({ name: "x", onRequest: () => (calls++, new Response("ok")) });
	try {
		const path = `/t/${t.srv.token}/ext/x/a`;
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: `http://${t.srv.host}:${t.srv.port}` } })).status).toBe(200);
		expect(calls).toBe(1);
	} finally {
		t.srv.stop();
	}
});

test("with authenticate the path token is ignored", async () => {
	const seen: any[] = [];
	const t = launch({ name: "x", onRequest: (_r, _u, c) => (seen.push(c.principal), new Response("ok")) }, { authenticate: (req) => req.headers.get("x-user") ?? undefined });
	try {
		const path = `/t/${t.srv.token}/ext/x/a`;
		expect((await get(t.srv, path)).status).toBe(401);
		expect((await get(t.srv, path, { headers: { "x-user": "ann" } })).status).toBe(200);
		// A malformed path token doesn't stop `authenticate` from deciding.
		expect((await get(t.srv, "/t/%E0%A4%A/ext/x/a", { headers: { "x-user": "bob" } })).status).toBe(200);
		expect(seen).toEqual(["ann", "bob"]);
	} finally {
		t.srv.stop();
	}
});

const pub = (u: URL) => u.pathname.startsWith("/ext/x/mcp/");

test("an extension route not marked public needs authenticate to identify the request", async () => {
	let calls = 0;
	const t = launch({ name: "x", onRequest: () => (calls++, new Response("ok")) }, { authenticate: (req) => req.headers.get("x-user") ?? undefined });
	try {
		expect((await get(t.srv, "/ext/x/mcp/s/a")).status).toBe(401);
		expect(calls).toBe(0);
	} finally {
		t.srv.stop();
	}
});

test("a public extension route skips authenticate and gets no principal", async () => {
	const seen: any[] = [];
	const t = launch({ name: "x", publicRoutes: pub, onRequest: (_r, _u, c) => (seen.push(c.principal), new Response("ok")) }, { authenticate: (req) => req.headers.get("x-user") ?? undefined });
	try {
		expect((await get(t.srv, "/ext/x/mcp/s/a")).status).toBe(200);
		expect((await get(t.srv, "/ext/x/mcp/s/a", { headers: { "x-user": "ann" } })).status).toBe(200);
		expect(seen).toEqual([undefined, undefined]);
		expect((await get(t.srv, "/ext/x/other")).status).toBe(401);
		expect(seen.length).toBe(2);
	} finally {
		t.srv.stop();
	}
});

test("a public extension route needs no token and ignores a wrong path token", async () => {
	const seen: string[] = [];
	const t = launch({ name: "x", publicRoutes: pub, onRequest: (_r, u) => (seen.push(u.pathname), new Response("ok")) });
	try {
		expect((await get(t.srv, "/ext/x/mcp/s/a")).status).toBe(200);
		expect((await get(t.srv, "/t/wrong/ext/x/mcp/s/a")).status).toBe(200);
		expect((await get(t.srv, "/ext/x/mcp/s/a?token=nope")).status).toBe(200);
		expect(seen).toEqual(["/ext/x/mcp/s/a", "/ext/x/mcp/s/a", "/ext/x/mcp/s/a"]);
		expect((await get(t.srv, "/ext/x/other")).status).toBe(401);
		expect((await get(t.srv, "/t/wrong/ext/x/other")).status).toBe(401);
	} finally {
		t.srv.stop();
	}
});

test("a public extension route still refuses another Origin", async () => {
	let calls = 0;
	const t = launch({ name: "x", publicRoutes: pub, onRequest: () => (calls++, new Response("ok")) });
	try {
		const path = "/ext/x/mcp/s/a";
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: "https://evil.example" } })).status).toBe(403);
		expect(calls).toBe(0);
		expect((await get(t.srv, path, { method: "POST", headers: { Origin: `http://${t.srv.host}:${t.srv.port}` } })).status).toBe(200);
		expect((await get(t.srv, path, { method: "POST" })).status).toBe(200);
		expect(calls).toBe(2);
	} finally {
		t.srv.stop();
	}
});

test("a publicRoutes that throws or returns a non-true value counts as not public", async () => {
	let calls = 0;
	const throws = launch({ name: "x", publicRoutes: () => { throw new Error("boom"); }, onRequest: () => (calls++, new Response("ok")) });
	const truthy = launch({ name: "x", publicRoutes: (() => "yes") as unknown as (u: URL) => boolean, onRequest: () => (calls++, new Response("ok")) });
	try {
		expect((await get(throws.srv, "/ext/x/mcp/s/a")).status).toBe(401);
		expect((await get(truthy.srv, "/ext/x/mcp/s/a")).status).toBe(401);
		expect(calls).toBe(0);
		expect((await get(throws.srv, `/ext/x/mcp/s/a?token=${throws.srv.token}`)).status).toBe(200);
	} finally {
		throws.srv.stop();
		truthy.srv.stop();
	}
});
