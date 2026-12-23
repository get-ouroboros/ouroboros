import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_MESSAGE_BYTES, MAX_OVERRIDE_MESSAGE_BYTES } from "../src/index.ts";
import { randomLocalhost, startServer } from "../src/server.ts";
import { Session, SessionManager, SettingsStore, type Principal } from "@get-ouroboros/ouroboros-core";
import { MAX_ATTACHMENTS_BYTES, type BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const dir = mkdtempSync(join(tmpdir(), "ouro-upload-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Limit = (principal: Principal | undefined) => number;

/** A server whose sessions are given the same limit function as startServer (when `limit` is set). */
const launch = (limit?: Limit, extra: Partial<Parameters<typeof startServer>[0]> = {}) => {
	let n = 0;
	const sessions = new SessionManager(
		(_id, _peers, _cwd, _fork, owner) =>
			new Session({
				create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
				parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
				cwd: dir,
				builder: { spec: "claude:opus" },
				simplifier: { spec: "agy:gemini" },
				rounds: 1,
				...(limit && { maxFileBytes: () => limit(owner) }),
			}),
		() => `s${++n}`,
	);
	if (!extra.authenticate) sessions.create();
	const srv = startServer({ sessions, port: 0, host: randomLocalhost(), settings: new SettingsStore(join(dir, "settings.json")), ...(limit && { maxFileBytes: limit }), ...extra });
	const open = async (user?: string) => {
		const q = extra.authenticate ? "" : `?token=${srv.token}`;
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws${q}`, { headers: { Origin: `http://${srv.host}:${srv.port}`, ...(user && { "x-user": user }) } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 500 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		/** Attaches a file of `bytes` to a chat message: "accepted", or why it was refused. */
		const attach = async (bytes: number) => {
			const name = `f${bytes}.bin`;
			sock.send(JSON.stringify({ type: "chat", role: "builder", text: name, files: [{ name, data: Buffer.alloc(bytes).toString("base64") }] }));
			const r = await waitFor((m) => (m.type === "user" && m.text === name) || (m.type === "rejected" && m.message.startsWith(name)));
			return r.type === "user" ? "accepted" : (r.message as string);
		};
		/** All messages, once the connect ones had time to arrive. */
		const connected = async () => {
			await waitFor((m) => m.type === "sessions");
			await Bun.sleep(50);
			return msgs;
		};
		return { sock, msgs, waitFor, attach, connected };
	};
	return { srv, open };
};

const limitsOf = (msgs: any[]) => msgs.filter((m) => m.type === "uploadLimit").map((m) => m.maxFileBytes);
const MB = 1024 * 1024;

test("without the option no uploadLimit is sent and the default limit applies", async () => {
	const t = launch();
	try {
		const c = await t.open();
		const msgs = await c.connected();
		expect(limitsOf(msgs)).toEqual([]);
		expect(msgs.some((m) => m.type === "settings")).toBe(true);
		expect(await c.attach(11 * MB)).toContain("the limit is 10 MB");
	} finally {
		t.srv.stop();
	}
});

test("the cap for an override leaves room for the attachments, under the default cap", () => {
	expect(MAX_OVERRIDE_MESSAGE_BYTES).toBeGreaterThan((MAX_ATTACHMENTS_BYTES * 4) / 3);
	expect(MAX_OVERRIDE_MESSAGE_BYTES).toBeLessThan(MAX_MESSAGE_BYTES);
});

test("a lower limit is sent before the settings and enforced by the session", async () => {
	const t = launch(() => 1024);
	try {
		const c = await t.open();
		const msgs = await c.connected();
		expect(limitsOf(msgs)).toEqual([1024]);
		expect(msgs.findIndex((m) => m.type === "uploadLimit")).toBeLessThan(msgs.findIndex((m) => m.type === "settings"));
		expect(await c.attach(1024)).toBe("accepted");
		expect(await c.attach(2048)).toBe("f2048.bin is 2.0 KB; the limit is 1.0 KB.");
	} finally {
		t.srv.stop();
	}
});

test("a higher limit and no limit accept a file the default refuses", async () => {
	for (const [limit, sent] of [[20 * MB, 20 * MB], [Infinity, "unlimited"]] as const) {
		const t = launch(() => limit);
		try {
			const c = await t.open();
			expect(limitsOf(await c.connected())).toEqual([sent]);
			expect(await c.attach(11 * MB)).toBe("accepted");
		} finally {
			t.srv.stop();
		}
	}
});

test("with authenticate each user gets and is held to their own limit", async () => {
	const t = launch((p) => (p === "alice" ? Infinity : 1024), { authenticate: (req) => req.headers.get("x-user") ?? undefined });
	try {
		const alice = await t.open("alice");
		const bob = await t.open("bob");
		expect(limitsOf(await alice.connected())).toEqual(["unlimited"]);
		expect(limitsOf(await bob.connected())).toEqual([1024]);
		expect(await alice.attach(2048)).toBe("accepted");
		expect(await bob.attach(2048)).toContain("the limit is");
	} finally {
		t.srv.stop();
	}
});

test("a hosted server sends uploadLimit, though no settings", async () => {
	const t = launch(() => Infinity, { hosted: true });
	try {
		const c = await t.open();
		const msgs = await c.connected();
		expect(limitsOf(msgs)).toEqual(["unlimited"]);
		expect(msgs.some((m) => m.type === "settings")).toBe(false);
		expect(await c.attach(11 * MB)).toBe("accepted");
	} finally {
		t.srv.stop();
	}
});

test("a throw or an invalid limit is logged, nothing is sent and the connection works", async () => {
	const error = spyOn(console, "error").mockImplementation(() => {});
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const bad: Limit[] = [
		() => {
			throw new Error("boom");
		},
		() => NaN,
		() => -1,
		() => -Infinity,
		() => "5" as unknown as number,
	];
	try {
		for (const limit of bad) {
			// Only startServer gets the bad function; the session keeps its default.
			const t = launch(undefined, { maxFileBytes: limit });
			try {
				const c = await t.open();
				const msgs = await c.connected();
				expect(limitsOf(msgs)).toEqual([]);
				expect(msgs.some((m) => m.type === "settings")).toBe(true);
				expect(await c.attach(16)).toBe("accepted");
			} finally {
				t.srv.stop();
			}
		}
		expect(error).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(bad.length - 1);
	} finally {
		error.mockRestore();
		warn.mockRestore();
	}
});
