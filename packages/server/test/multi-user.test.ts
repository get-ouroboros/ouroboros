import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedbackStore } from "@get-ouroboros/ouroboros-core";
import { ImageStore } from "@get-ouroboros/ouroboros-core";
import { SettingsStore } from "@get-ouroboros/ouroboros-core";
import { injectAuthMarker, randomLocalhost, startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { SessionManager, type SessionBuilder } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const dir = mkdtempSync(join(tmpdir(), "ouro-multi-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
const manager = new SessionManager(
	(_id, peers, cwd = "/tmp") =>
		new Session({
			create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd,
			builder: { spec: "claude:opus" },
			simplifier: { spec: "agy:gemini" },
			rounds: 1,
			peers,
		}),
	() => `m${++seq}`,
);
const webDir = mkdtempSync(join(tmpdir(), "ouro-multi-web-"));
writeFileSync(join(webDir, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><title>X</title></head><body></body></html>');
afterAll(() => rmSync(webDir, { recursive: true, force: true }));
const stores = new Map<string, SettingsStore>();
const firstCalls: string[] = [];
const host = randomLocalhost();
// Users are named by the "x-user" header (a stand-in for a cookie or similar); "cookie" works the same.
const server = startServer({
	sessions: manager,
	port: 0,
	host,
	webDir,
	authenticate: (req) => req.headers.get("x-user") ?? new URL(req.url).searchParams.get("u") ?? undefined,
	onFirstSession: async (p) => {
		firstCalls.push(p);
		await Bun.sleep(20);
		if (p === "carol") manager.create(undefined, p);
	},
	settingsFor: (p) => {
		let s = stores.get(p);
		if (!s) stores.set(p, (s = new SettingsStore(join(dir, `${p}.json`))));
		return s;
	},
});
afterAll(() => server.stop());
const base = `http://${server.host}:${server.port}`;

async function connect(user: string, sessionId?: string) {
	const q = sessionId ? `?session=${sessionId}` : "";
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws${q}`, { headers: { Origin: base, "x-user": user } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

const alice = manager.create(undefined, "alice");
const bob = manager.create(undefined, "bob");

test("authenticate replaces the token check: 401 without a user, Origin still enforced", async () => {
	const headers = { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Origin: base };
	expect((await fetch(`${base}/ws`, { headers })).status).toBe(401);
	expect((await fetch(`${base}/ws?token=secret`, { headers })).status).toBe(401);
	expect((await fetch(`${base}/ws`, { headers: { ...headers, "x-user": "alice", Origin: "http://evil.example" } })).status).toBe(403);
	expect((await fetch(`${base}/read-image?session=${alice.id}&path=/x`)).status).toBe(401);
	expect((await fetch(`${base}/event-image?ref=x`)).status).toBe(401);
});

test("each user's socket gets only their own sessions, and cannot open another's", async () => {
	const a = await connect("alice");
	expect((await a.waitFor((m) => m.type === "sessions")).sessions.map((s: any) => s.id)).toEqual([alice.id]);
	expect((await a.waitFor((m) => m.type === "state")).state).toBeTruthy();
	// asking for bob's session id lands on alice's own
	const sneaky = await connect("alice", bob.id);
	await sneaky.waitFor((m) => m.type === "sessions");
	sneaky.sock.send(JSON.stringify({ type: "rename", title: "mine" }));
	await Bun.sleep(30);
	expect(alice.session.title).toBe("mine");
	expect(bob.session.title).not.toBe("mine");
	// closing someone else's session is rejected
	a.sock.send(JSON.stringify({ type: "closeSession", id: bob.id }));
	expect(await a.waitFor((m) => m.type === "rejected" && m.message.includes(`No session ${bob.id}`))).toBeTruthy();
	expect(manager.list("bob").map((s) => s.id)).toEqual([bob.id]);
	// a new session is owned by its creator and only announced to them
	const b = await connect("bob");
	await b.waitFor((m) => m.type === "sessions");
	a.sock.send(JSON.stringify({ type: "newSession" }));
	const { id } = await a.waitFor((m) => m.type === "sessionCreated");
	expect(manager.ownerOf(id)).toBe("alice");
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 2)).toBeTruthy();
	await Bun.sleep(30);
	expect(b.msgs.filter((m) => m.type === "sessions").every((m) => m.sessions.length === 1 && m.sessions[0].id === bob.id)).toBe(true);
	a.sock.close();
	b.sock.close();
	sneaky.sock.close();
});

test("settingsFor isolates settings changes per user", async () => {
	const a = await connect("alice");
	const b = await connect("bob");
	await a.waitFor((m) => m.type === "settings");
	await b.waitFor((m) => m.type === "settings");
	a.sock.send(JSON.stringify({ type: "setSettings", settings: { checkUpdates: false } }));
	expect(await a.waitFor((m) => m.type === "settings" && m.settings.checkUpdates === false)).toBeTruthy();
	await Bun.sleep(30);
	expect(b.msgs.some((m) => m.type === "settings" && m.settings.checkUpdates === false)).toBe(false);
	expect(stores.get("alice")!.get().checkUpdates).toBe(false);
	expect(stores.get("bob")!.get().checkUpdates).not.toBe(false);
	a.sock.close();
	b.sock.close();
});

test("setLoop changes only the session the socket is on", async () => {
	const one = manager.create(undefined, "erin");
	const two = manager.create(undefined, "erin");
	const a = await connect("erin", one.id);
	await a.waitFor((m) => m.type === "state");
	a.sock.send(JSON.stringify({ type: "setLoop", on: false }));
	await a.waitFor((m) => m.type === "state" && m.state.loopEnabled === false);
	expect(one.session.snapshot().loopEnabled).toBe(false);
	expect(two.session.snapshot().loopEnabled).toBe(true);
	a.sock.send(JSON.stringify({ type: "setLoop", on: "no" }));
	expect(await a.waitFor((m) => m.type === "rejected" && m.message.includes("setLoop"))).toBeTruthy();
	a.sock.close();
});

test("publish(msg, principal) reaches only that user; without a principal everyone", async () => {
	const a = await connect("alice");
	const b = await connect("bob");
	await a.waitFor((m) => m.type === "sessions");
	await b.waitFor((m) => m.type === "sessions");
	server.publish({ type: "hello", n: 1 }, "alice");
	server.publish({ type: "hello", n: 2 });
	expect(await a.waitFor((m) => m.type === "hello" && m.n === 2)).toBeTruthy();
	expect(await b.waitFor((m) => m.type === "hello" && m.n === 2)).toBeTruthy();
	expect(a.msgs.some((m) => m.type === "hello" && m.n === 1)).toBe(true);
	expect(b.msgs.some((m) => m.type === "hello" && m.n === 1)).toBe(false);
	a.sock.close();
	b.sock.close();
});

test("a new user's first connect creates their session once, even for concurrent connects", async () => {
	const [c1, c2] = await Promise.all([connect("carol"), connect("carol")]);
	await c1.waitFor((m) => m.type === "sessions");
	expect(manager.list("carol")).toHaveLength(1);
	expect(firstCalls.filter((p) => p === "carol")).toHaveLength(1);
	// with no onFirstSession result the default session is created
	const d = await connect("dave");
	expect((await d.waitFor((m) => m.type === "sessions")).sessions).toHaveLength(1);
	expect(manager.list("dave")).toHaveLength(1);
	c1.sock.close();
	c2.sock.close();
	d.sock.close();
});

test("/event-image does not serve another user's image ref", async () => {
	const data = Buffer.from(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 6, 0, 0, 0])).toString("base64");
	(alice.session as unknown as { emit(e: unknown): void }).emit({ type: "agent", role: "builder", turn: 1, event: { type: "image", mimeType: "image/png", data } });
	const a = await connect("alice");
	const replay = await a.waitFor((m) => m.type === "replay");
	const ref = replay.events.find((e: any) => e.type === "agent" && e.event.type === "image").event.ref;
	expect((await fetch(`${base}/event-image?ref=${ref}`, { headers: { "x-user": "alice" } })).status).toBe(200);
	expect((await fetch(`${base}/event-image?ref=${ref}`, { headers: { "x-user": "bob" } })).status).toBe(404);
	a.sock.close();
});

// ---- Further multi-user behaviour, each on a server of its own ----

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 6, 0, 0, 0]);

const newSession = (cwd = "/tmp", extra: Partial<ConstructorParameters<typeof Session>[0]> = {}, peers?: () => string | undefined) =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		peers,
		...extra,
	});

/** A manager whose builder is `build` (given the session's cwd and owner), counting ids. */
const managerWith = (build: (cwd: string, owner: string | undefined) => Session = (cwd) => newSession(cwd)) => {
	let n = 0;
	const built: { id: string; owner?: string; cwd?: string; fork: boolean }[] = [];
	const builder: SessionBuilder = (id, _peers, cwd, fork, owner) => {
		built.push({ id, owner, cwd, fork: !!fork });
		return build(cwd ?? "/tmp", owner);
	};
	return { manager: new SessionManager(builder, () => `x${++n}`), built };
};

const report = (title: string) => ({ category: "bug" as const, title, details: "d", role: "builder" as const, kind: "claude" as const, model: "m" });
const emitPermission = (s: Session, id: string) => (s as unknown as { emit(e: unknown): void }).emit({ type: "permission", id, role: "builder", tool: "Bash", summary: "ls" });

const launch = (opts: Partial<Parameters<typeof startServer>[0]> & { sessions: SessionManager }) => {
	const srv = startServer({ port: 0, host: randomLocalhost(), authenticate: (req) => req.headers.get("x-user") ?? undefined, ...opts });
	const origin = `http://${srv.host}:${srv.port}`;
	const open = async (user: string, sessionId?: string) => {
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws${sessionId ? `?session=${sessionId}` : ""}`, { headers: { Origin: origin, "x-user": user } } as unknown as string[]);
		const msgs: any[] = [];
		const text = () => msgs.filter((m) => m.type === "termData").map((m) => m.data).join("");
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		const waitText = async (t: string) => {
			for (let i = 0; i < 300 && !text().includes(t); i++) await Bun.sleep(10);
			return text().includes(t);
		};
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		return { sock, msgs, waitFor, waitText, text, send: (m: object) => sock.send(JSON.stringify(m)) };
	};
	const upgrade = (user?: string) =>
		fetch(`${origin}/ws`, { headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Origin: origin, ...(user && { "x-user": user }) } });
	return { srv, origin, open, upgrade };
};

test("onConnect and onMessage receive the principal", async () => {
	const { manager: m } = managerWith();
	const seen: { connect?: string; message?: string } = {};
	const t = launch({
		sessions: m,
		onConnect: (_send, ctx) => void (seen.connect = ctx.principal),
		onMessage: (msg, ctx) => {
			if ((msg as { type: string }).type !== "ping") return false;
			seen.message = ctx.principal;
			ctx.reply({ type: "pong" });
			return true;
		},
	});
	try {
		const a = await t.open("alice");
		await a.waitFor((x) => x.type === "sessions");
		expect(seen.connect).toBe("alice");
		a.send({ type: "ping" });
		expect(await a.waitFor((x) => x.type === "pong")).toBeTruthy();
		expect(seen.message).toBe("alice");
		a.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("authenticate throwing or rejecting answers 401", async () => {
	const { manager: m } = managerWith();
	const sync = launch({ sessions: m, authenticate: () => { throw new Error("boom"); } });
	const rejects = launch({ sessions: m, authenticate: async () => { throw new Error("boom"); } });
	try {
		for (const t of [sync, rejects]) {
			expect((await t.upgrade("alice")).status).toBe(401);
			expect((await fetch(`${t.origin}/event-image?ref=x`)).status).toBe(401);
			expect((await fetch(`${t.origin}/read-image?path=/x`)).status).toBe(401);
		}
	} finally {
		sync.srv.stop();
		rejects.srv.stop();
	}
});

test("403 when onFirstSession rejects, and when no default session can be created", async () => {
	const { manager: m } = managerWith();
	const rejecting = launch({ sessions: m, onFirstSession: async () => { throw new Error("no room"); } });
	const throwing = launch({ sessions: m, onFirstSession: () => { throw new Error("no room"); } });
	const bare = launch({ sessions: new SessionManager() });
	try {
		expect((await rejecting.upgrade("zed")).status).toBe(403);
		expect((await throwing.upgrade("zed")).status).toBe(403);
		expect((await bare.upgrade("zed")).status).toBe(403);
		expect(m.list("zed")).toHaveLength(0);
	} finally {
		rejecting.srv.stop();
		throwing.srv.stop();
		bare.srv.stop();
	}
});

test("a second connect waits while onFirstSession is still setting the session up", async () => {
	const { manager: m } = managerWith();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	let calls = 0;
	const t = launch({
		sessions: m,
		onFirstSession: async (p) => {
			calls++;
			m.create(undefined, p);
			await gate;
		},
	});
	try {
		let first = false;
		let second = false;
		const c1 = t.open("erin").then((c) => ((first = true), c));
		await Bun.sleep(40);
		// the session exists already, but the first connect has not finished: the second must not slip through
		expect(m.list("erin")).toHaveLength(1);
		const c2 = t.open("erin").then((c) => ((second = true), c));
		await Bun.sleep(100);
		expect(first).toBe(false);
		expect(second).toBe(false);
		release();
		const [a, b] = await Promise.all([c1, c2]);
		expect(calls).toBe(1);
		expect(m.list("erin")).toHaveLength(1);
		a.sock.close();
		b.sock.close();
	} finally {
		release();
		t.srv.stop();
	}
});

test("the SessionBuilder is given the owner for create, fork and a first-connect default session", async () => {
	const { manager: m, built } = managerWith();
	const t = launch({ sessions: m });
	try {
		const a = await t.open("fay");
		await a.waitFor((x) => x.type === "sessions");
		expect(built.map((b) => b.owner)).toEqual(["fay"]);
		a.send({ type: "newSession" });
		await a.waitFor((x) => x.type === "sessionCreated");
		expect(built.map((b) => b.owner)).toEqual(["fay", "fay"]);
		a.send({ type: "forkSession" });
		await a.waitFor((x) => x.type === "sessionCreated" && x.id !== built[1]!.id);
		expect(built).toHaveLength(3);
		expect(built[2]).toMatchObject({ owner: "fay", fork: true });
		expect(m.create(undefined, "gus").id && built.at(-1)!.owner).toBe("gus");
		a.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("/read-image serves a user's own session only", async () => {
	const imgDir = realpathSync(mkdtempSync(join(tmpdir(), "ouro-multi-img-")));
	try {
		writeFileSync(join(imgDir, "pic.png"), PNG);
		const { manager: m } = managerWith((cwd) => newSession(cwd));
		const al = m.create(undefined, "alice");
		m.create(undefined, "bob");
		const path = join(imgDir, "pic.png");
		(al.session as unknown as { onAgentEvent(r: string, e: unknown): void }).onAgentEvent("builder", { type: "tool", name: "Read", input: { file_path: path } });
		const t = launch({ sessions: m });
		try {
			const q = `${t.origin}/read-image?session=${al.id}&path=${encodeURIComponent(path)}`;
			expect((await fetch(q, { headers: { "x-user": "alice" } })).status).toBe(200);
			expect((await fetch(q, { headers: { "x-user": "bob" } })).status).toBe(404);
		} finally {
			t.srv.stop();
		}
	} finally {
		rmSync(imgDir, { recursive: true, force: true });
	}
});

test("feedbackFor keeps feedback per user: initial message, delete, dismiss and broadcasts", async () => {
	const { manager: m } = managerWith();
	const fdir = mkdtempSync(join(tmpdir(), "ouro-multi-fb-"));
	const fb = new Map<string, FeedbackStore>();
	const store = (p: string) => fb.get(p) ?? (fb.set(p, new FeedbackStore(join(fdir, `${p}.jsonl`))), fb.get(p)!);
	const ae = store("alice").add(report("alice's"));
	const be = store("bob").add(report("bob's"));
	const t = launch({ sessions: m, feedbackFor: store });
	try {
		const a = await t.open("alice");
		const b = await t.open("bob");
		expect((await a.waitFor((x) => x.type === "feedback")).entries.map((e: any) => e.title)).toEqual(["alice's"]);
		expect((await b.waitFor((x) => x.type === "feedback")).entries.map((e: any) => e.title)).toEqual(["bob's"]);
		// a broadcast reaches only the owner
		store("alice").add(report("alice's 2"));
		expect(await a.waitFor((x) => x.type === "feedback" && x.entries.length === 2)).toBeTruthy();
		await Bun.sleep(40);
		expect(b.msgs.filter((x) => x.type === "feedback").every((x) => x.entries.length === 1 && x.entries[0].title === "bob's")).toBe(true);
		// acting on another user's entry id finds nothing in one's own store
		b.send({ type: "deleteFeedback", feedbackId: ae.id });
		expect(await b.waitFor((x) => x.type === "rejected")).toBeTruthy();
		b.send({ type: "dismissFeedback", feedbackId: ae.id, dismissed: true });
		await Bun.sleep(40);
		expect(store("alice").list().find((e) => e.id === ae.id)?.dismissed).toBeUndefined();
		// own entries
		b.send({ type: "dismissFeedback", feedbackId: be.id, dismissed: true });
		expect(await b.waitFor((x) => x.type === "feedback" && x.entries[0]?.dismissed)).toBeTruthy();
		expect(store("alice").list().some((e) => e.dismissed)).toBe(false);
		a.send({ type: "deleteFeedback", feedbackId: ae.id });
		expect(await a.waitFor((x) => x.type === "feedback" && x.entries.length === 1)).toBeTruthy();
		expect(store("bob").list()).toHaveLength(1);
		a.sock.close();
		b.sock.close();
	} finally {
		t.srv.stop();
		rmSync(fdir, { recursive: true, force: true });
	}
});

test("feedbackVisible hides the feedback list from a user but their reports are still stored", async () => {
	const { manager: m } = managerWith();
	const fdir = mkdtempSync(join(tmpdir(), "ouro-multi-fbv-"));
	const fb = new Map<string, FeedbackStore>();
	const store = (p: string) => fb.get(p) ?? (fb.set(p, new FeedbackStore(join(fdir, `${p}.jsonl`))), fb.get(p)!);
	const ae = store("alice").add(report("alice's"));
	const be = store("bob").add(report("bob's"));
	const t = launch({ sessions: m, feedbackFor: store, feedbackVisible: (p) => p === "alice" });
	try {
		const a = await t.open("alice");
		const b = await t.open("bob");
		expect((await a.waitFor((x) => x.type === "feedback")).entries.map((e: any) => e.title)).toEqual(["alice's"]);
		store("bob").add(report("bob's 2"));
		store("alice").add(report("alice's 2"));
		expect(await a.waitFor((x) => x.type === "feedback" && x.entries.length === 2)).toBeTruthy();
		await Bun.sleep(40);
		expect(b.msgs.some((x) => x.type === "feedback")).toBe(false);
		expect(store("bob").list()).toHaveLength(2);
		b.send({ type: "deleteFeedback", feedbackId: be.id });
		expect(await b.waitFor((x) => x.type === "rejected")).toBeTruthy();
		b.send({ type: "dismissFeedback", feedbackId: be.id, dismissed: true });
		await Bun.sleep(40);
		expect(b.msgs.filter((x) => x.type === "rejected")).toHaveLength(2);
		expect(store("bob").list()).toHaveLength(2);
		expect(store("bob").list().some((e) => e.dismissed)).toBe(false);
		a.send({ type: "deleteFeedback", feedbackId: ae.id });
		expect(await a.waitFor((x) => x.type === "feedback" && x.entries.length === 1)).toBeTruthy();
		a.sock.close();
		b.sock.close();
	} finally {
		t.srv.stop();
		rmSync(fdir, { recursive: true, force: true });
	}
});

test("feedbackVisible is evaluated once per connection", async () => {
	const { manager: m } = managerWith();
	const fdir = mkdtempSync(join(tmpdir(), "ouro-multi-fbc-"));
	const fb = new Map<string, FeedbackStore>();
	const store = (p: string) => fb.get(p) ?? (fb.set(p, new FeedbackStore(join(fdir, `${p}.jsonl`))), fb.get(p)!);
	const visible = new Set<string>();
	const t = launch({ sessions: m, feedbackFor: store, feedbackVisible: (p) => visible.has(p) });
	try {
		const old = await t.open("bob");
		visible.add("bob");
		const fresh = await t.open("bob");
		expect((await fresh.waitFor((x) => x.type === "feedback")).entries).toEqual([]);
		store("bob").add(report("later"));
		expect(await fresh.waitFor((x) => x.type === "feedback" && x.entries.length === 1)).toBeTruthy();
		await Bun.sleep(40);
		expect(old.msgs.some((x) => x.type === "feedback")).toBe(false);
		old.sock.close();
		fresh.sock.close();
	} finally {
		t.srv.stop();
		rmSync(fdir, { recursive: true, force: true });
	}
});

test("feedbackVisible also gates the shared feedback store", async () => {
	const { manager: m } = managerWith();
	const fdir = mkdtempSync(join(tmpdir(), "ouro-multi-fbs-"));
	const shared = new FeedbackStore(join(fdir, "shared.jsonl"));
	shared.add(report("one"));
	const t = launch({ sessions: m, feedback: shared, feedbackVisible: (p) => p === "alice" });
	try {
		const a = await t.open("alice");
		const b = await t.open("bob");
		expect((await a.waitFor((x) => x.type === "feedback")).entries).toHaveLength(1);
		shared.add(report("two"));
		expect(await a.waitFor((x) => x.type === "feedback" && x.entries.length === 2)).toBeTruthy();
		await Bun.sleep(40);
		expect(b.msgs.some((x) => x.type === "feedback")).toBe(false);
		a.sock.close();
		b.sock.close();
	} finally {
		t.srv.stop();
		rmSync(fdir, { recursive: true, force: true });
	}
});

test("a throwing feedbackVisible hides the feedback, and the store is not resolved for unrelated messages", async () => {
	const { manager: m } = managerWith();
	const fdir = mkdtempSync(join(tmpdir(), "ouro-multi-fbt-"));
	const fb = new Map<string, FeedbackStore>();
	const resolved: string[] = [];
	const store = (p: string) => {
		resolved.push(p);
		return fb.get(p) ?? (fb.set(p, new FeedbackStore(join(fdir, `${p}.jsonl`))), fb.get(p)!);
	};
	const logged = spyOn(console, "error").mockImplementation(() => {});
	const t = launch({
		sessions: m,
		feedbackFor: store,
		feedbackVisible: () => {
			throw new Error("role lookup failed");
		},
	});
	try {
		const b = await t.open("bob");
		b.send({ type: "active", active: true });
		b.send({ type: "deleteFeedback", feedbackId: "x" });
		expect((await b.waitFor((x) => x.type === "rejected")).message).toBe("Feedback is not available to you.");
		b.send({ type: "dismissFeedback", feedbackId: "x", dismissed: true });
		await Bun.sleep(40);
		expect(b.msgs.filter((x) => x.type === "rejected").map((x) => x.message)).toEqual(["Feedback is not available to you.", "Feedback is not available to you."]);
		expect(b.msgs.some((x) => x.type === "feedback")).toBe(false);
		expect(resolved).toEqual([]);
		expect(logged).toHaveBeenCalled();
		b.sock.close();
	} finally {
		logged.mockRestore();
		t.srv.stop();
		rmSync(fdir, { recursive: true, force: true });
	}
});

test("ntfy uses the owner's settings, and another user's active page does not suppress it", async () => {
	const { manager: m } = managerWith();
	const sdir = mkdtempSync(join(tmpdir(), "ouro-multi-ntfy-"));
	const got: Record<string, { body: any }[]> = { alice: [], bob: [] };
	const fakes = Object.fromEntries(
		["alice", "bob"].map((p) => [p, Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { got[p]!.push({ body: await req.json() }); return Response.json({ id: "x" }); } })]),
	);
	const ntfyStores = new Map<string, SettingsStore>();
	const store = (p: string) => {
		let s = ntfyStores.get(p);
		if (!s) {
			ntfyStores.set(p, (s = new SettingsStore(join(sdir, `${p}.json`))));
			if (fakes[p]) s.update({ ntfyUrl: `http://127.0.0.1:${fakes[p].port}/${p}-topic` });
		}
		return s;
	};
	const al = m.create(undefined, "alice");
	const bo = m.create(undefined, "bob");
	const t = launch({ sessions: m, settingsFor: store });
	try {
		const b = await t.open("bob");
		await b.waitFor((x) => x.type === "sessions");
		b.send({ type: "active", active: true });
		await Bun.sleep(40);
		emitPermission(al.session, "p1");
		await Bun.sleep(100);
		expect(got.alice!.map((g) => g.body.topic)).toEqual(["alice-topic"]);
		expect(got.bob).toHaveLength(0);
		// bob's own active page suppresses bob's notification only
		emitPermission(bo.session, "p2");
		await Bun.sleep(100);
		expect(got.bob).toHaveLength(0);
		b.send({ type: "active", active: false });
		await Bun.sleep(40);
		emitPermission(bo.session, "p3");
		await Bun.sleep(100);
		expect(got.bob!.map((g) => g.body.topic)).toEqual(["bob-topic"]);
		expect(got.alice).toHaveLength(1);
		b.sock.close();
	} finally {
		t.srv.stop();
		for (const f of Object.values(fakes)) f.stop(true);
		rmSync(sdir, { recursive: true, force: true });
	}
});

test("/event-image: a ref saved in a store shared by all sessions is not served to another user", async () => {
	const idir = mkdtempSync(join(tmpdir(), "ouro-multi-evimg-"));
	try {
		const images = new ImageStore(idir);
		const saved = images.putEvent({ type: "agent", role: "builder", turn: 1, event: { type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") } } as never);
		const ref = (saved as unknown as { event: { ref: string } }).event.ref;
		const { manager: m } = managerWith((cwd, owner) => newSession(cwd, { images, ...(owner === "alice" && { restore: { events: [saved] } }) }));
		m.create(undefined, "alice");
		m.create(undefined, "bob");
		const t = launch({ sessions: m });
		try {
			const get = (u: string) => fetch(`${t.origin}/event-image?ref=${ref}`, { headers: { "x-user": u } });
			expect((await get("alice")).status).toBe(200);
			expect((await get("bob")).status).toBe(404);
		} finally {
			t.srv.stop();
		}
	} finally {
		rmSync(idir, { recursive: true, force: true });
	}
});

test("closeFolder: closes the user's own sessions in the folder only; a malformed one is rejected", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ouro-folders-")));
	for (const d of ["a", "b"]) mkdirSync(join(root, d));
	let n = 0;
	const m = new SessionManager((_id, _peers, cwd) => newSession(cwd ?? root), () => `c${++n}`, root);
	for (const who of ["alice", "bob"]) {
		m.create("a", who);
		m.create("b", who);
	}
	const t = launch({ sessions: m });
	try {
		const a = await t.open("alice");
		const a2 = await t.open("alice");
		const b = await t.open("bob");
		for (const c of [a, a2, b]) await c.waitFor((x) => x.type === "sessions");
		a.send({ type: "closeFolder", folder: join(root, "a") });
		const gone = (x: any) => x.type === "sessions" && JSON.stringify(x.folders) === JSON.stringify([join(root, "b")]) && x.sessions.every((s: any) => s.cwd === join(root, "b"));
		expect(await a.waitFor(gone)).toBeTruthy();
		expect(await a2.waitFor(gone)).toBeTruthy();
		await Bun.sleep(30);
		expect(m.folders("bob")).toEqual([join(root, "a"), join(root, "b")]);
		expect(m.list("bob")).toHaveLength(2);
		expect(b.msgs.filter((x) => x.type === "sessions").every((x) => x.folders.includes(join(root, "a")))).toBe(true);
		a.send({ type: "closeFolder", folder: 1 });
		for (let i = 0; i < 100 && !a.msgs.some((x) => x.type === "rejected"); i++) await Bun.sleep(10);
		expect(a.msgs.filter((x) => x.type === "rejected" && x.message === "folder must be a string.")).toHaveLength(1);
		for (const c of [a, a2, b]) c.sock.close();
	} finally {
		t.srv.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reorderFolders: the new order goes to the user's own clients only; a malformed one is rejected", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ouro-folders-")));
	for (const d of ["a", "b"]) mkdirSync(join(root, d));
	let n = 0;
	const m = new SessionManager((_id, _peers, cwd) => newSession(cwd ?? root), () => `f${++n}`, root);
	for (const who of ["alice", "bob"]) {
		m.create("a", who);
		m.create("b", who);
	}
	const t = launch({ sessions: m });
	try {
		const a = await t.open("alice");
		const a2 = await t.open("alice");
		const b = await t.open("bob");
		for (const c of [a, a2, b]) await c.waitFor((x) => x.type === "sessions");
		const order = [join(root, "b"), join(root, "a")];
		a.send({ type: "reorderFolders", folders: order });
		const same = (x: any) => x.type === "sessions" && JSON.stringify(x.folders) === JSON.stringify(order);
		expect(await a.waitFor(same)).toBeTruthy();
		expect(await a2.waitFor(same)).toBeTruthy();
		await Bun.sleep(30);
		expect(b.msgs.filter((x) => x.type === "sessions").every((x) => x.folders[0] === join(root, "a"))).toBe(true);
		expect(m.folders("bob")).toEqual([join(root, "a"), join(root, "b")]);
		a.send({ type: "reorderFolders", folders: "b" });
		a.send({ type: "reorderFolders", folders: [1] });
		for (let i = 0; i < 100 && a.msgs.filter((x) => x.type === "rejected").length < 2; i++) await Bun.sleep(10);
		expect(a.msgs.filter((x) => x.type === "rejected" && x.message === "folders must be an array of strings.")).toHaveLength(2);
		for (const c of [a, a2, b]) c.sock.close();
	} finally {
		t.srv.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("the served page carries the auth marker with authenticate, and not without", async () => {
	const html = await (await fetch(`${base}/`)).text();
	expect(html).toContain('<head><meta name="ouroboros-auth" content="server"><meta charset="utf-8">');
	const plain = startServer({ sessions: new SessionManager(), port: 0, host, webDir, token: "t" });
	try {
		const page = await (await fetch(`http://${plain.host}:${plain.port}/`)).text();
		expect(page).not.toContain("ouroboros-auth");
	} finally {
		plain.stop();
	}
});

test("the auth marker goes after <head> (not <header>), case-insensitively, else after the doctype", () => {
	const meta = '<meta name="ouroboros-auth" content="server">';
	expect(injectAuthMarker("<!doctype html><HEAD lang=x><title>t</title>")).toBe(`<!doctype html><HEAD lang=x>${meta}<title>t</title>`);
	expect(injectAuthMarker("<!DOCTYPE html><header>h</header>")).toBe(`<!DOCTYPE html>${meta}<header>h</header>`);
	expect(injectAuthMarker("<p>x</p>")).toBe(`${meta}<p>x</p>`);
});

test("closeOwner closes all of one owner's sessions without a replacement and leaves others alone", async () => {
	const { manager: m } = managerWith();
	const a1 = m.create(undefined, "ann");
	const a2 = m.create(undefined, "ann");
	const o = m.create(undefined, "ben");
	const events: any[] = [];
	m.subscribe((e) => events.push(e));
	const closed = await m.closeOwner("ann");
	expect(closed.map((e) => e.id).toSorted()).toEqual([a1.id, a2.id].toSorted());
	expect(m.all("ann")).toHaveLength(0);
	expect(m.all("ben").map((e) => e.id)).toEqual([o.id]);
	expect(events.filter((e) => e.type === "removed").map((e) => e.id).toSorted()).toEqual([a1.id, a2.id].toSorted());
	expect(events.some((e) => e.type === "added")).toBe(false);
	expect(await m.closeOwner("ann")).toEqual([]);
	await m.closeAll();
});

test("closeOwner publishes only an empty list to a connected client, and the next connection starts afresh", async () => {
	manager.create(undefined, "dora");
	manager.create(undefined, "dora");
	const c = await connect("dora");
	expect((await c.waitFor((m) => m.type === "sessions")).sessions).toHaveLength(2);
	const before = firstCalls.filter((p) => p === "dora").length;
	const mark = c.msgs.length;
	await manager.closeOwner("dora");
	await c.waitFor((m) => m.type === "sessions" && m.sessions.length === 0);
	await Bun.sleep(30);
	const lists = c.msgs.slice(mark).filter((m) => m.type === "sessions");
	expect(lists.length).toBeGreaterThan(0);
	expect(lists.every((m) => m.sessions.length === 0)).toBe(true);
	expect(manager.all("dora")).toHaveLength(0);
	c.sock.close();
	const again = await connect("dora");
	expect((await again.waitFor((m) => m.type === "sessions")).sessions).toHaveLength(1);
	expect(firstCalls.filter((p) => p === "dora").length).toBe(before + 1);
	again.sock.close();
});

const closedSock = (c: { sock: WebSocket }) => new Promise<void>((r) => (c.sock.readyState === 3 ? r() : c.sock.addEventListener("close", () => r())));

test("closeOwner closes the owner's sockets once; a refused user gets 401 on reconnect, an allowed one starts afresh", async () => {
	const { manager: m } = managerWith();
	const refused = new Set<string>();
	const first: string[] = [];
	const t = launch({
		sessions: m,
		authenticate: (req) => {
			const u = req.headers.get("x-user") ?? undefined;
			return u && !refused.has(u) ? u : undefined;
		},
		onFirstSession: (p) => {
			first.push(p);
			m.create(undefined, p);
		},
	});
	try {
		m.create(undefined, "eve");
		m.create(undefined, "eve");
		m.create(undefined, "fay");
		const e1 = await t.open("eve");
		const e2 = await t.open("eve");
		const f = await t.open("fay");
		for (const c of [e1, e2, f]) await c.waitFor((x) => x.type === "sessions");
		const closes: number[] = [];
		e1.sock.onclose = (ev) => closes.push(ev.code);
		// an ordinary close leaves a replacement, so the sockets stay open
		await m.close(m.all("eve")[0]!.id, "eve");
		await Bun.sleep(30);
		expect(e1.sock.readyState).toBe(1);
		refused.add("eve");
		await m.closeOwner("eve");
		await Promise.all([closedSock(e1), closedSock(e2)]);
		expect(closes).toEqual([1008]);
		expect(f.sock.readyState).toBe(1);
		expect((await t.upgrade("eve")).status).toBe(401);
		refused.delete("eve");
		const again = await t.open("eve");
		expect((await again.waitFor((x) => x.type === "sessions")).sessions).toHaveLength(1);
		expect(first).toEqual(["eve"]);
		for (const c of [again, f]) c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("a page served with both appName and authenticate carries the name and the marker", async () => {
	const srv = startServer({ sessions: new SessionManager(), port: 0, host, webDir, appName: "Acme", authenticate: () => "u" });
	try {
		const page = await (await fetch(`http://${srv.host}:${srv.port}/`)).text();
		expect(page).toContain('<meta name="ouroboros-auth" content="server">');
		expect(page).toContain("<title>Acme</title>");
	} finally {
		srv.stop();
	}
});

test("fork rejects when the source is closed while its fork source is being taken", async () => {
	const { manager: m, built } = managerWith();
	const src = m.create(undefined, "eve");
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const real = src.session.forkSource.bind(src.session);
	src.session.forkSource = async () => (await gate, real());
	const forking = m.fork(src.id);
	await m.closeOwner("eve");
	release();
	await expect(forking).rejects.toThrow(`No session ${src.id}.`);
	expect(m.all("eve")).toHaveLength(0);
	expect(built.filter((b) => b.fork)).toHaveLength(0);
});
