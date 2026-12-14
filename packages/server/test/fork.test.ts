import { afterAll, expect, test } from "bun:test";
import { startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { SessionManager } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

/** A FakeBackend whose conversation id is its resume id, else one made up per backend. */
class ConvBackend extends FakeBackend {
	sid = this.opts?.resumeSessionId ?? `conv-${this.role}-${Math.random().toString(36).slice(2, 8)}`;
	/** Only Claude can fork: the copy is a new conversation id. */
	fork = this.kind === "claude" ? async () => `fork-of-${this.sid}` : undefined;
}

const backends = new Map<string, Record<string, ConvBackend>>();
let seq = 0;
const manager = new SessionManager(
	(id, peers, cwd, fork) => {
		const own: Record<string, ConvBackend> = {};
		backends.set(id, own);
		const resume = fork?.resume ?? {};
		const spec = (role: string, fallback: string) => fork?.roles[role] ?? { spec: fallback };
		return new Session({
			create: (kind, o) => {
				const b = new ConvBackend(kind, o.role, o.model, o.effort, [], { ...o, resumeSessionId: resume[o.role] });
				if (!o.side) own[o.role] = b;
				return b;
			},
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd: cwd ?? "/tmp/fork",
			builder: spec("builder", "claude:opus"),
			simplifier: spec("simplifier", "agy:gemini"),
			rounds: fork?.rounds ?? 1,
			restore: fork?.restore,
			peers,
		});
	},
	() => `f${++seq}`,
);
const first = manager.create();
const server = startServer({ sessions: manager, port: 0, token: "secret" });
afterAll(() => server.stop());

async function connect(session?: string) {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=secret${session ? `&session=${session}` : ""}`, { headers: { Origin: `http://${server.host}:${server.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

test("forkSession opens a session that forks the source's conversations, models and transcript", async () => {
	const src = first.session;
	await src.chat("builder", "hello source");
	await src.setEffort("builder", "high");
	src.rounds = 3;
	const srcBuilder = backends.get(first.id)!.builder!;
	const srcLog = src.history().length;

	const a = await connect(first.id);
	await a.waitFor((m) => m.type === "sessions");
	a.sock.send(JSON.stringify({ type: "forkSession", prompt: "in the fork" }));
	const created = await a.waitFor((m) => m.type === "sessionCreated");
	expect(created.id).not.toBe(first.id);
	// The simplifier (agy) can't fork its conversation, so the reply names it.
	expect(created.note).toContain("Simplifier");

	const fork = manager.get(created.id).session;
	expect(fork.cwd).toBe(src.cwd);

	const fb = backends.get(created.id)!;
	// The fork resumes its own copy of the conversation, not the source's.
	expect(fb.builder!.opts?.resumeSessionId).toBe(`fork-of-${srcBuilder.sid}`);
	expect(fb.simplifier!.opts?.resumeSessionId).toBeUndefined();
	expect(fork.snapshot().roles.builder!.effort).toBe("high");
	expect(fork.rounds).toBe(3);

	// The transcript came along, and the prompt went to the fork only.
	await a.waitFor(() => fb.builder!.prompts.length > 0);
	for (let i = 0; i < 100 && fork.busy; i++) await Bun.sleep(10);
	expect(fork.history().some((e) => e.type === "user" && e.text === "hello source")).toBe(true);
	expect(fb.builder!.prompts.at(-1)).toContain("in the fork");
	expect(srcBuilder.prompts.some((p) => p.includes("in the fork"))).toBe(false);
	expect(src.history().length).toBe(srcLog);
	a.sock.close();
});

test("a fork of a session with no turns reports nothing unforked", async () => {
	const fresh = manager.create();
	const { note, session } = await manager.fork(fresh.id);
	expect(note).toBeUndefined();
	expect(session.history()).toEqual([]);
});

test("a fork taken mid-turn closes the open turn in its transcript", async () => {
	const s = manager.create();
	backends.get(s.id)!.builder!.replies.push("hang");
	const running = s.session.chat("builder", "long task");
	for (let i = 0; i < 100 && !s.session.busy; i++) await Bun.sleep(5);
	const { session: fork } = await manager.fork(s.id);
	expect(fork.busy).toBe(false);
	const h = fork.history();
	const start = h.find((e) => e.type === "turn-start");
	expect(start && h.some((e) => e.type === "turn-end" && e.turn === (start as { turn: number }).turn)).toBe(true);
	expect(s.session.busy).toBe(true);
	await s.session.stop();
	await running;
});

test("forking a fork resumes the copy of the first fork's own conversation", async () => {
	const a = manager.create();
	await a.session.chat("builder", "one");
	const b = await manager.fork(a.id);
	const bSid = backends.get(b.id)!.builder!.sid;
	expect(bSid).toBe(`fork-of-${backends.get(a.id)!.builder!.sid}`);
	const c = await manager.fork(b.id);
	expect(backends.get(c.id)!.builder!.opts?.resumeSessionId).toBe(`fork-of-${bSid}`);
});
