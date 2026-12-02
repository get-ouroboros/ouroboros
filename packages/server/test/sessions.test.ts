import { afterAll, expect, test } from "bun:test";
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
const base = `http://${server.host}:${server.port}`;
afterAll(() => server.stop());

async function connect(session?: string) {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=secret${session ? `&session=${session}` : ""}`, { headers: { Origin: base } } as unknown as string[]);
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

	// An unknown id falls back to the first session; the shown session can't be closed from its own client.
	const c = await connect("nope");
	b.sock.send(JSON.stringify({ type: "closeSession", id }));
	expect((await b.waitFor((m) => m.type === "rejected")).message).toMatch(/another session/);
	c.sock.send(JSON.stringify({ type: "closeSession", id }));
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 1)).toBeTruthy();
	for (let i = 0; i < 50 && !builders.get(id)!.closed; i++) await Bun.sleep(10);
	expect(builders.get(id)!.closed).toBe(true);
	c.sock.send(JSON.stringify({ type: "closeSession", id: first.id }));
	expect((await c.waitFor((m) => m.type === "rejected")).message).toMatch(/another session|last session/);
	for (const x of [a, b, c]) x.sock.close();
});

test("the peer note is prepended once, and again only when the peers' status changes", async () => {
	const m = new SessionManager((id, peers) =>
		new Session({
			create: (kind, o) => {
				const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
				if (o.role === "builder") builders.set(`p-${id}`, b);
				return b;
			},
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd: "/tmp/peers",
			builder: { spec: "claude:opus" },
			simplifier: { spec: "agy:gemini" },
			rounds: 1,
			generateTitle: async (text) => text,
			peers,
		}),
	);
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
