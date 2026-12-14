import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomLocalhost, startServer, type ExtensionHandlers } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { SessionManager } from "@get-ouroboros/ouroboros-core";
import { SettingsStore } from "@get-ouroboros/ouroboros-core";
import type { Updater } from "../src/update.ts";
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

const launch = (extra: Partial<Parameters<typeof startServer>[0]> = {}) => {
	let n = 0;
	const sessions = new SessionManager((_id, _peers, cwd) => newSession(cwd), () => `s${++n}`);
	sessions.add("main", () => newSession());
	const srv = startServer({ sessions, port: 0, host: randomLocalhost(), ...extra });
	const open = async (user?: string) => {
		const q = extra.authenticate ? "" : `?token=${srv.token}`;
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws${q}`, { headers: { Origin: `http://${srv.host}:${srv.port}`, ...(user && { "x-user": user }) } } as unknown as string[]);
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

const fakeUpdater = { installing: false, check: async () => {}, install: async () => {}, get: () => ({}), subscribe: () => () => {} } as unknown as Updater;

test("a hosted server refuses host-wide messages before onMessage and replies with the request id", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-hosted-"));
	const seen: string[] = [];
	let restarts = 0;
	const t = launch({
		hosted: true,
		onRestart: async () => () => void restarts++,
		updater: fakeUpdater,
		settings: new SettingsStore(join(dir, "settings.json")),
		onEnableRemote: async () => "https://x",
		onDisableRemote: async () => {},
		onMessage: (m) => (seen.push(m.type), true),
	});
	try {
		const c = await t.open();
		for (const type of ["restart", "setYolo", "listDirs", "setSettings", "enableRemote", "disableRemote", "checkUpdate", "installUpdate", "ntfyTest"]) {
			c.send({ type, id: `id-${type}` });
			const r = await c.waitFor((m) => m.type === "rejected" && m.id === `id-${type}`);
			expect(r.message).toBe(`"${type}" is not available on this server.`);
		}
		c.send({ type: "newSession", cwd: "/tmp", id: "ns-cwd" });
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "ns-cwd")).message).toContain("cwd");
		expect(c.msgs.some((m) => m.type === "sessionCreated")).toBe(false);
		c.send({ type: "newSession", id: "ns" });
		expect(await c.waitFor((m) => m.type === "sessionCreated")).toBeDefined();
		expect(seen).toEqual([]);
		expect(restarts).toBe(0);
	} finally {
		t.srv.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a hosted server lets closeSession through, and it closes the session", async () => {
	const t = launch({ hosted: true });
	try {
		const c = await t.open();
		c.send({ type: "newSession", id: "ns" });
		const created = await c.waitFor((m) => m.type === "sessionCreated");
		expect(await c.waitFor((m) => m.type === "sessions" && m.sessions.some((x: any) => x.id === created.id))).toBeDefined();
		// Only what arrives after the close counts (the lists sent before it lack the new session too).
		c.msgs.length = 0;
		c.send({ type: "closeSession", id: created.id });
		const after = await c.waitFor((m) => m.type === "sessions" && !m.sessions.some((x: any) => x.id === created.id));
		expect(after).toBeDefined();
		expect(t.sessions.list().some((x) => x.id === created.id)).toBe(false);
		expect(c.msgs.some((m) => m.type === "rejected")).toBe(false);
	} finally {
		t.srv.stop();
	}
});

test("a hosted server sends no restartable, update, remote or settings messages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-hosted-"));
	const t = launch({
		hosted: true,
		onRestart: async () => () => {},
		updater: fakeUpdater,
		remote: { hostname: "box.example.ts.net" },
		settings: new SettingsStore(join(dir, "settings.json")),
	});
	try {
		const c = await t.open();
		await c.waitFor((m) => m.type === "sessions");
		await Bun.sleep(50);
		const types = new Set(c.msgs.map((m) => m.type));
		for (const type of ["restartable", "update", "remote", "settings"]) expect(types.has(type)).toBe(false);
	} finally {
		t.srv.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("without hosted the same options send those messages and restart goes through", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-hosted-"));
	const t = launch({
		onRestart: async () => () => {},
		updater: fakeUpdater,
		remote: { hostname: "box.example.ts.net" },
		settings: new SettingsStore(join(dir, "settings.json")),
	});
	try {
		const c = await t.open();
		for (const type of ["restartable", "update", "remote", "settings"]) expect(await c.waitFor((m) => m.type === type)).toBeDefined();
	} finally {
		t.srv.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a hostWide extension is stopped and dropped on a hosted server, kept otherwise", async () => {
	for (const hosted of [true, false]) {
		const log: string[] = [];
		const ext: ExtensionHandlers = {
			hostWide: true,
			onConnect: (c) => c.send({ type: "xavailable" }),
			onMessage: (m, c) => (m.type === "xcmd" ? (c.reply({ type: "xdone" }), true) : false),
			stop: () => void log.push("stop"),
		};
		const other: ExtensionHandlers = { onConnect: (c) => c.send({ type: "yavailable" }) };
		const t = launch({ hosted, extensions: [() => ext, () => other] });
		try {
			const c = await t.open();
			await c.waitFor((m) => m.type === "yavailable");
			c.send({ type: "xcmd", id: "q" });
			if (hosted) {
				expect((await c.waitFor((m) => m.type === "rejected" && m.id === "q")).message).toBe('Unknown message type "xcmd".');
				expect(c.msgs.some((m) => m.type === "xavailable")).toBe(false);
				expect(log).toEqual(["stop"]);
			} else {
				expect(await c.waitFor((m) => m.type === "xdone")).toBeDefined();
				expect(c.msgs.some((m) => m.type === "xavailable")).toBe(true);
				expect(log).toEqual([]);
			}
		} finally {
			t.srv.stop();
		}
		expect(log).toEqual(["stop"]);
	}
});

test("authorizeMessage: false refuses, a throw refuses with its message, both with the request id", async () => {
	const seen: string[] = [];
	const t = launch({
		authorizeMessage: (m) => {
			if (m.type === "no") return false;
			if (m.type === "boom") throw new Error("nope, sorry");
			if (m.type === "late") return Promise.reject(new Error("late nope"));
			return undefined;
		},
		onMessage: (m) => (seen.push(m.type), true),
	});
	try {
		const c = await t.open();
		c.send({ type: "no", id: "1" });
		c.send({ type: "boom", id: "2" });
		c.send({ type: "late", id: "3" });
		c.send({ type: "fine", id: "4" });
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "1")).message).toBe("Not allowed.");
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "2")).message).toBe("nope, sorry");
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "3")).message).toBe("late nope");
		await Bun.sleep(50);
		expect(seen).toEqual(["fine"]);
	} finally {
		t.srv.stop();
	}
});

test("authorizeMessage can rewrite a message; replies keep the original request id", async () => {
	const got: any[] = [];
	const t = launch({
		authorizeMessage: (m) => (m.type === "orig" ? { type: "rewritten", extra: 1 } : true),
		onMessage: (m, ctx) => {
			got.push(m);
			ctx.reply({ type: "echo", of: m.type });
			return true;
		},
	});
	try {
		const c = await t.open();
		c.send({ type: "orig", id: "r1" });
		const e = await c.waitFor((m) => m.type === "echo");
		expect(e).toMatchObject({ of: "rewritten", id: "r1" });
		expect(got).toEqual([{ type: "rewritten", extra: 1 }]);
	} finally {
		t.srv.stop();
	}
});

test("authorizeMessage runs before the hosted check", async () => {
	const t = launch({ hosted: true, authorizeMessage: (m) => (m.type === "x" ? { type: "restart" } : undefined) });
	try {
		const c = await t.open();
		c.send({ type: "x", id: "h" });
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "h")).message).toBe('"restart" is not available on this server.');
	} finally {
		t.srv.stop();
	}
});

test("an async authorizeMessage still delivers one socket's messages in arrival order", async () => {
	const started: number[] = [];
	const done: number[] = [];
	const delays = [60, 5, 30, 0, 15];
	const t = launch({
		authorizeMessage: async (m) => {
			await Bun.sleep(delays[(m as unknown as { n: number }).n]!);
			return undefined;
		},
		onMessage: async (m) => {
			const n = (m as unknown as { n: number }).n;
			started.push(n);
			// A slow handler must not hold back later messages.
			if (n === 0) await Bun.sleep(400);
			done.push(n);
			return true;
		},
	});
	try {
		const c = await t.open();
		for (let n = 0; n < 5; n++) c.send({ type: "x", n });
		for (let i = 0; i < 300 && done.length < 5; i++) await Bun.sleep(10);
		expect(started).toEqual([0, 1, 2, 3, 4]);
		expect(done).toEqual([1, 2, 3, 4, 0]);
	} finally {
		t.srv.stop();
	}
});

test("a sync authorizeMessage dispatches synchronously and sees the principal", async () => {
	const ctxs: any[] = [];
	const t = launch({
		authenticate: (req) => req.headers.get("x-user") ?? undefined,
		onFirstSession: () => {},
		authorizeMessage: (m, ctx) => {
			ctxs.push({ type: m.type, ...ctx });
			return undefined;
		},
		onMessage: () => true,
	});
	try {
		t.sessions.create(undefined, "alice");
		const c = await t.open("alice");
		c.send({ type: "x" });
		for (let i = 0; i < 100 && !ctxs.length; i++) await Bun.sleep(10);
		expect(ctxs[0].principal).toBe("alice");
		expect(typeof ctxs[0].sessionId).toBe("string");
	} finally {
		t.srv.stop();
	}
});

test("authorizeMessage never sees a message that is not an object with a string type", async () => {
	const seen: unknown[] = [];
	const t = launch({ authorizeMessage: (m) => void seen.push(m) });
	try {
		const c = await t.open();
		for (const raw of ["null", "42", "[]", '{"id":"a"}', '{"type":1,"id":"b"}']) c.sock.send(raw);
		await c.waitFor((m) => m.type === "rejected" && m.id === "b");
		expect(c.msgs.filter((m) => m.type === "rejected")).toHaveLength(5);
		expect(c.msgs.find((m) => m.id === "a").message).toBe("A message needs a string `type`.");
		expect(seen).toEqual([]);
	} finally {
		t.srv.stop();
	}
});

test("a verdict that settles after the socket closed is dropped, and queued messages are not authorized", async () => {
	const authorized: string[] = [];
	const handled: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const t = launch({
		authorizeMessage: async (m) => {
			authorized.push(m.type);
			if (m.type === "first") await gate;
		},
		onMessage: (m) => (handled.push(m.type), true),
	});
	try {
		const c = await t.open();
		c.send({ type: "first" });
		c.send({ type: "second" });
		for (let i = 0; i < 100 && !authorized.length; i++) await Bun.sleep(10);
		c.sock.close();
		await Bun.sleep(50);
		release();
		await Bun.sleep(50);
		expect(authorized).toEqual(["first"]);
		expect(handled).toEqual([]);
	} finally {
		t.srv.stop();
	}
});

test("the sessions message carries hosted: true only on a hosted server", async () => {
	for (const hosted of [true, false]) {
		const t = launch({ hosted });
		try {
			const c = await t.open();
			const m = await c.waitFor((x) => x.type === "sessions");
			expect(m).toBeDefined();
			expect("hosted" in m).toBe(hosted);
			if (hosted) expect(m.hosted).toBe(true);
		} finally {
			t.srv.stop();
		}
	}
});
