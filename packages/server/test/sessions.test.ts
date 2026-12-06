import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { Session } from "../src/session.ts";
import { SessionManager } from "../src/sessions.ts";
import type { BackendKind } from "@zolbooo/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

/** Builders by session id, to check where prompts went. */
const builders = new Map<string, FakeBackend>();
let seq = 0;
const manager = new SessionManager(
	(id, peers) =>
		new Session({
			create: (kind, o) => {
				const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
				if (o.role === "builder") builders.set(id, b);
				return b;
			},
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd: "/tmp/shared",
			builder: { spec: "claude:opus" },
			simplifier: { spec: "agy:gemini" },
			rounds: 1,
			generateTitle: async (text) => `T ${text}`,
			peers,
		}),
	() => `s${++seq}`,
);
const first = manager.create();
const server = startServer({ sessions: manager, port: 0, token: "secret" });
afterAll(() => server.stop());

async function connect(session?: string, srv: { host: string; port: number } = server) {
	const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=secret${session ? `&session=${session}` : ""}`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

test("newSession creates a session, routes its client's messages to it, and broadcasts the list", async () => {
	const a = await connect();
	expect((await a.waitFor((m) => m.type === "sessions")).sessions.map((s: any) => s.id)).toEqual([first.id]);
	a.sock.send(JSON.stringify({ type: "newSession" }));
	const { id } = await a.waitFor((m) => m.type === "sessionCreated");
	expect(id).not.toBe(first.id);
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 2)).toBeTruthy();

	const b = await connect(id);
	expect((await b.waitFor((m) => m.type === "state")).state.cwd).toBe("/tmp/shared");
	b.sock.send(JSON.stringify({ type: "chat", role: "builder", text: "only in b" }));
	expect(await b.waitFor((m) => m.type === "turn-end" && m.role === "builder")).toBeTruthy();
	expect(builders.get(id)!.prompts.at(-1)).toContain("only in b");
	expect(builders.get(first.id)!.prompts).toHaveLength(0);
	// The first client sees none of b's events, but gets the new title in the sessions list.
	expect(a.msgs.some((m) => m.type === "user")).toBe(false);
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.some((s: any) => s.id === id && s.title === "T only in b"))).toBeTruthy();

	// An unknown id falls back to the first session; a client can close the session it shows.
	const c = await connect("nope");
	b.sock.send(JSON.stringify({ type: "closeSession", id }));
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 1)).toBeTruthy();
	for (let i = 0; i < 50 && !builders.get(id)!.closed; i++) await Bun.sleep(10);
	expect(builders.get(id)!.closed).toBe(true);
	c.sock.send(JSON.stringify({ type: "closeSession", id: first.id }));
	// Closing the last session leaves a fresh, empty one in its directory, and a new message there works.
	const fresh = await c.waitFor((m) => m.type === "sessions" && m.sessions.length === 1 && m.sessions[0].id !== first.id);
	const z = await connect(fresh.sessions[0].id);
	z.sock.send(JSON.stringify({ type: "chat", role: "builder", text: "after close" }));
	expect(await z.waitFor((m) => m.type === "turn-end" && m.role === "builder")).toBeTruthy();
	expect(await z.waitFor((m) => m.type === "sessions" && m.sessions[0].title === "T after close")).toBeTruthy();
	expect(c.msgs.some((m) => m.type === "rejected")).toBe(false);
	z.sock.close();
	for (const x of [a, b, c]) x.sock.close();
});

const peerSession = (id: string, peers: () => string | undefined, cwd: string, key = id) =>
	new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			if (o.role === "builder") builders.set(key, b);
			return b;
		},
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		generateTitle: async (text) => text,
		peers,
	});

test("the peer note is prepended once, and again only when the peers' status changes", async () => {
	const m = new SessionManager((id, peers) => peerSession(id, peers, "/tmp/peers", `p-${id}`));
	const a = m.add("a");
	const b = m.add("b");
	const ab = builders.get("p-a")!;
	await a.session.chat("builder", "alone");
	expect(ab.prompts[0]).toBe("alone");

	await b.session.chat("builder", "fix the parser");
	await Bun.sleep(0);
	await a.session.chat("builder", "one");
	expect(ab.prompts[1]).toStartWith("<system-reminder>\nOther agent sessions are working in this same directory concurrently:\n- fix the parser (idle)");
	expect(ab.prompts[1]).toEndWith("\n\none");
	await a.session.chat("builder", "two");
	expect(ab.prompts[2]).toBe("two");

	builders.get("p-b")!.replies = ["hang"];
	const running = b.session.chat("builder", "more");
	await Bun.sleep(0);
	await a.session.chat("builder", "three");
	expect(ab.prompts[3]).toContain("- fix the parser (busy)");
	await b.session.stop();
	await running;
	await m.closeAll();
});

test("workspaces: newSession in a directory inside the root, listDirs, and rejections", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-ws-"));
	mkdirSync(join(root, "sub"));
	mkdirSync(join(root, "zed"));
	const wm = new SessionManager((id, peers, cwd = root) => peerSession(id, peers, cwd, `w-${id}`), () => `w${++seq}`, root);
	wm.create();
	const srv = startServer({ sessions: wm, port: 0, token: "secret" });
	try {
		const a = await connect(undefined, srv);
		const list = await a.waitFor((m) => m.type === "sessions");
		expect(list.root).toBe(root);
		expect(list.sessions[0].cwd).toBe(root);
		a.sock.send(JSON.stringify({ type: "newSession", cwd: "sub" }));
		const { id } = await a.waitFor((m) => m.type === "sessionCreated");
		expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.some((s: any) => s.id === id && s.cwd === join(root, "sub")))).toBeTruthy();
		const b = await connect(id, srv);
		expect((await b.waitFor((m) => m.type === "state")).state.cwd).toBe(join(root, "sub"));

		a.sock.send(JSON.stringify({ type: "newSession", cwd: "../x", id: "r1" }));
		expect((await a.waitFor((m) => m.type === "rejected" && m.id === "r1")).message).toBeTruthy();
		a.sock.send(JSON.stringify({ type: "listDirs", id: "d1" }));
		expect(await a.waitFor((m) => m.type === "dirs")).toEqual({ type: "dirs", id: "d1", root, path: "", dirs: ["sub", "zed"] });
		for (const x of [a, b]) x.sock.close();
	} finally {
		srv.stop();
		await wm.closeAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a manager without a root rejects workspaces", () => {
	expect(() => manager.create("sub")).toThrow("Workspaces are not available.");
	expect(() => manager.dirs()).toThrow("Workspaces are not available.");
});

test("the peer note lists sessions in overlapping directories, with where they are", async () => {
	const m = new SessionManager((id, peers, cwd = "/repo") => peerSession(id, peers, cwd, `o-${id}`), undefined, "/repo");
	const parent = m.add("parent");
	m.add("child", undefined, "/repo/packages/web");
	m.add("sibling", undefined, "/repo/packages/server");
	await m.get("child").session.chat("builder", "fix the parser");
	await m.get("sibling").session.chat("builder", "tune the server");
	await Bun.sleep(0);
	const note = m.peerNote("parent")!;
	expect(note).toContain("Other agent sessions are working in this directory or ones that overlap it concurrently:");
	expect(note).toContain("- fix the parser (idle, in /repo/packages/web)");
	expect(note).toContain("- tune the server (idle, in /repo/packages/server)");
	await parent.session.chat("builder", "build");
	await Bun.sleep(0);
	const childNote = m.peerNote("child")!;
	expect(childNote).toContain("- build (idle, in /repo)");
	expect(childNote).not.toContain("tune the server");
	await m.closeAll();
});

test("the session list reports a session waiting on a permission answer, and broadcasts the change", async () => {
	const { id, session } = manager.create();
	const b = builders.get(id)!;
	const waiting = () => manager.list().find((s) => s.id === id)?.waiting;
	const seen: (string | undefined)[] = [];
	const unsub = manager.subscribe((e) => {
		if (e.type === "changed" && e.id === id) seen.push(waiting());
	});
	b.replies = [async () => ({ text: String(await b.opts!.askPermission!({ tool: "Bash", summary: "ls" })), stopReason: "end_turn" })];
	const turn = session.chat("builder", "go");
	for (let i = 0; i < 50 && !waiting(); i++) await Bun.sleep(1);
	expect(waiting()).toBe("permission");
	const req = session.history().find((e) => e.type === "permission") as { id: string };
	session.answerPermission(req.id, true);
	await turn;
	expect(waiting()).toBeUndefined();
	// Both transitions reached subscribers (the server broadcasts the list on "changed").
	expect(seen).toContain("permission");
	expect(seen.at(-1)).toBeUndefined();
	unsub();
	await manager.close(id);
});

test("closing the last session replaces it with a fresh one in the same directory", async () => {
	const m = new SessionManager((id, peers, cwd = "/tmp/default") => peerSession(id, peers, cwd, `only-${id}`), () => `o${++seq}`);
	m.add("first", undefined, "/tmp/only");
	await m.close("first");
	const list = m.list();
	expect(list).toHaveLength(1);
	expect(list[0]!.id).not.toBe("first");
	expect(list[0]!.cwd).toBe("/tmp/only");
	await m.closeAll();
});

test("newSession with a prompt sends it to the new session's primary agent", async () => {
	const a = await connect();
	a.sock.send(JSON.stringify({ type: "newSession", prompt: "hello" }));
	const { id } = await a.waitFor((m) => m.type === "sessionCreated");
	for (let i = 0; i < 100 && !builders.get(id)?.prompts.length; i++) await Bun.sleep(10);
	expect(builders.get(id)!.prompts.join("\n")).toContain("hello");
	expect(a.msgs.some((m) => m.type === "rejected")).toBe(false);
	a.sock.send(JSON.stringify({ type: "closeSession", id }));
	a.sock.close();
});

test("a session is listed as empty until its first turn starts", async () => {
	const m = new SessionManager((id, peers) => peerSession(id, peers, "/tmp/empty", `empty-${id}`), () => `e${++seq}`);
	const { session } = m.create();
	expect(m.list()[0]!.empty).toBe(true);
	await session.chat("builder", "hello");
	expect(m.list()[0]!.empty).toBeUndefined();
	await m.closeAll();
});

const folderManager = (root?: string, folders: string[] = []) =>
	new SessionManager((id, peers, cwd = root ?? "/tmp/nf") => peerSession(id, peers, cwd, `f-${id}`), () => `f${++seq}`, root, folders);

test("folders: seeded in order, then recorded by first appearance, and kept after closing", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	mkdirSync(join(root, "a"));
	mkdirSync(join(root, "b"));
	try {
		const wm = folderManager(root, [join(root, "b")]);
		expect(wm.folders()).toEqual([join(root, "b")]);
		wm.create();
		const a = wm.create("a");
		wm.create("b");
		expect(wm.folders()).toEqual([join(root, "b"), root, join(root, "a")]);
		await wm.close(a.id);
		expect(wm.folders()).toContain(join(root, "a"));
		await wm.closeAll();
		expect(wm.folders()).toContain(join(root, "a"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("folders: seeds drop missing and out-of-root entries and normalise duplicates", () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	const outside = mkdtempSync(join(tmpdir(), "sessions-outside-"));
	mkdirSync(join(root, "a"));
	mkdirSync(join(root, "b"));
	writeFileSync(join(root, "file"), "x");
	try {
		const wm = folderManager(root, [join(root, "b") + "/", join(root, "gone"), outside, join(root, "file"), join(root, "a"), join(root, "b"), join(root, "a", "..", "b")]);
		expect(wm.folders()).toEqual([join(root, "b"), join(root, "a")]);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("folders: ignored without a root", () => {
	const dir = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	try {
		const wm = folderManager(undefined, [dir]);
		expect(wm.folders()).toEqual([]);
		wm.add("x");
		expect(wm.folders()).toEqual(["/tmp/nf"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the sessions message carries folders with a root (kept after closing) and omits them without one", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-ws-"));
	mkdirSync(join(root, "sub"));
	const wm = folderManager(root);
	wm.create();
	const plain = folderManager();
	plain.create();
	const srv = startServer({ sessions: wm, port: 0, token: "secret" });
	const srv2 = startServer({ sessions: plain, port: 0, token: "secret" });
	try {
		const a = await connect(undefined, srv);
		expect((await a.waitFor((m) => m.type === "sessions")).folders).toEqual([root]);
		a.sock.send(JSON.stringify({ type: "newSession", cwd: "sub" }));
		const { id } = await a.waitFor((m) => m.type === "sessionCreated");
		expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 2 && m.folders?.length === 2)).toMatchObject({ folders: [root, join(root, "sub")] });
		a.sock.send(JSON.stringify({ type: "closeSession", id }));
		const after = await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 1 && m.sessions[0].cwd === root && m !== a.msgs[0] && a.msgs.indexOf(m) > a.msgs.findIndex((x) => x.type === "sessionCreated"));
		expect(after.folders).toEqual([root, join(root, "sub")]);

		const b = await connect(undefined, srv2);
		const list = await b.waitFor((m) => m.type === "sessions");
		expect("folders" in list).toBe(false);
		expect("root" in list).toBe(false);
		a.sock.close();
		b.sock.close();
	} finally {
		srv.stop();
		srv2.stop();
		await wm.closeAll();
		await plain.closeAll();
		rmSync(root, { recursive: true, force: true });
	}
});
