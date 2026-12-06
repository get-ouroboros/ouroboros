import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.ts";
import { SessionManager } from "../src/sessions.ts";
import { randomLocalhost, startServer } from "../src/server.ts";
import { TerminalManager } from "../src/terminal.ts";
import type { BackendKind } from "@zolbooo/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const sessions = new SessionManager();
sessions.add("main", () => newSession());
sessions.add("other", () => newSession());
const dir = realpathSync(mkdtempSync(join(tmpdir(), "ouro-term-")));
sessions.add("dir", () => newSession(dir));
const server = startServer({ sessions, port: 0, host: randomLocalhost(), token: "secret", terminalShell: ["/bin/sh"] });
afterAll(() => {
	server.stop();
	rmSync(dir, { recursive: true, force: true });
});

async function connect(session = "main") {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=secret&session=${session}`, { headers: { Origin: `http://${server.host}:${server.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const text = () => msgs.filter((m) => m.type === "termData").map((m) => m.data).join("");
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	const waitText = async (s: string) => {
		for (let i = 0; i < 300 && !text().includes(s); i++) await Bun.sleep(10);
		return text().includes(s);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	const send = (m: object) => sock.send(JSON.stringify(m));
	return { sock, msgs, send, waitFor, waitText, text };
}

test("open, input and output round trip, with scrollback replayed to a second client", async () => {
	const a = await connect();
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.type === "termData" && m.reset))?.data).toBe("");
	a.send({ type: "termInput", data: "echo mark$((20+22))\n" });
	expect(await a.waitText("mark42")).toBe(true);
	const b = await connect();
	b.send({ type: "termOpen", cols: 100, rows: 30 });
	const replay = await b.waitFor((m) => m.type === "termData" && m.reset);
	expect(replay.data).toContain("mark42");
	a.sock.close();
	b.sock.close();
});

test("a client that never opened the terminal gets no output, and a detached one stops getting it", async () => {
	const a = await connect();
	const idle = await connect();
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo seen1\n" });
	expect(await a.waitText("seen1")).toBe(true);
	a.send({ type: "termDetach" });
	await Bun.sleep(50);
	const before = a.msgs.length;
	a.send({ type: "termInput", data: "echo seen2\n" });
	await Bun.sleep(300);
	expect(a.msgs.length).toBe(before);
	expect(idle.msgs.some((m) => m.type === "termData" || m.type === "termExit")).toBe(false);
	a.sock.close();
	idle.sock.close();
});

test("termKill reports termExit and the next termOpen starts a fresh shell", async () => {
	const a = await connect("other");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo old1\n" });
	await a.waitText("old1");
	a.send({ type: "termKill" });
	expect(await a.waitFor((m) => m.type === "termExit")).toBeDefined();
	a.msgs.length = 0;
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.reset)).data).toBe("");
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	a.sock.close();
});

test("termOpen right after termKill (restart) starts a fresh shell, not the dying one", async () => {
	const a = await connect("other");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo before$((1+1))\n" });
	await a.waitText("before2");
	a.msgs.length = 0;
	a.send({ type: "termKill" });
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.reset)).data).toBe("");
	// The killed shell's exit is reported before the fresh shell's replay, and nothing exits after it.
	expect(a.msgs.findIndex((m) => m.type === "termExit")).toBeLessThan(a.msgs.findIndex((m) => m.reset));
	a.send({ type: "termInput", data: "echo after$((1+2))\n" });
	expect(await a.waitText("after3")).toBe(true);
	await Bun.sleep(200);
	expect(a.msgs.filter((m) => m.type === "termExit").length).toBe(1);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit" && a.msgs.filter((x) => x.type === "termExit").length === 2);
	a.sock.close();
});

test("termRestart gives every attached client a reset and a fresh shell, without termExit", async () => {
	const a = await connect("other");
	const b = await connect("other");
	for (const c of [a, b]) {
		c.send({ type: "termOpen", cols: 80, rows: 24 });
		await c.waitFor((m) => m.reset);
	}
	a.send({ type: "termInput", data: "echo oldpid=$$=\n" });
	// The evaluated $$, not the PTY's echo of the typed command.
	for (let i = 0; i < 300 && !/oldpid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	const pid = (c: typeof a) => /(?:old|new)pid=(\d+)=\r?\n/.exec(c.text().replaceAll("\r", ""))?.[1];
	const oldPid = pid(a);
	a.msgs.length = 0;
	b.msgs.length = 0;
	a.send({ type: "termRestart", cols: 90, rows: 20 });
	a.send({ type: "termInput", data: "echo newpid=$$=\n" });
	for (let i = 0; i < 300 && !/newpid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	await b.waitFor((m) => m.reset);
	await Bun.sleep(200);
	for (const c of [a, b]) {
		expect(c.msgs.filter((m) => m.reset).length).toBe(1);
		expect(c.msgs.some((m) => m.type === "termExit")).toBe(false);
	}
	expect(a.msgs.find((m) => m.reset).data).toBe("");
	for (let i = 0; i < 300 && !/newpid=\d+=/.test(b.text()); i++) await Bun.sleep(10);
	expect(b.text()).toMatch(/newpid=\d+=/);
	expect(oldPid).toBeDefined();
	expect(pid(a)).toBeDefined();
	expect(pid(a)).not.toBe(oldPid);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	await b.waitFor((m) => m.type === "termExit");
	a.sock.close();
	b.sock.close();
});

test("the shell starts in the session's working directory", async () => {
	const a = await connect("dir");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo \"cwd=$(pwd -P)=\"\n" });
	expect(await a.waitText(`cwd=${dir}=`)).toBe(true);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	a.sock.close();
});

test("a shell that exits on its own reports its exit code, and nothing after it", async () => {
	const a = await connect("dir");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "exit 7\n" });
	const exit = await a.waitFor((m) => m.type === "termExit");
	expect(exit).toMatchObject({ code: 7 });
	await Bun.sleep(100);
	expect(a.msgs.at(-1)).toBe(exit);
	a.sock.close();
});

test("attaching to a running shell sends output still being batched once, to each client", () => {
	const sent: string[] = [];
	const terms = new TerminalManager({ data: (_id, d) => sent.push(d), exit: () => {} }, ["/bin/sh"]);
	terms.open("s", dir, 80, 24);
	// Output that arrived but whose batch has not gone out yet.
	const priv = terms as unknown as { shells: Map<string, unknown>; output: (id: string, sh: unknown, text: string) => void };
	priv.output("s", priv.shells.get("s"), "batched-chunk");
	const scrollback = terms.open("s", dir, 80, 24);
	// The attached clients got it now; the new one gets it in the scrollback, and no later batch repeats it.
	expect(sent.join("")).toContain("batched-chunk");
	expect(scrollback.split("batched-chunk").length).toBe(2);
	priv.output("s", priv.shells.get("s"), "next");
	expect(sent.join("").split("batched-chunk").length).toBe(2);
	terms.disposeAll();
});

test("rejects bad sizes and input; input without a shell is ignored", async () => {
	const a = await connect("other");
	for (const m of [{ type: "termOpen", cols: 0, rows: 24 }, { type: "termOpen", cols: 80, rows: 1.5 }, { type: "termOpen", cols: "80", rows: 24 }, { type: "termInput", data: 5 }, { type: "termResize", cols: -1, rows: 5 }]) {
		a.msgs.length = 0;
		a.send(m);
		expect(await a.waitFor((x) => x.type === "rejected")).toBeDefined();
	}
	a.msgs.length = 0;
	a.send({ type: "termInput", data: "x" });
	a.send({ type: "termResize", cols: 80, rows: 24 });
	a.send({ type: "termKill" });
	await Bun.sleep(100);
	expect(a.msgs.some((m) => m.type === "rejected")).toBe(false);
	a.sock.close();
});

/** Whether the pid is alive. */
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function shellPid(a: Awaited<ReturnType<typeof connect>>) {
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo pid=$$=\n" });
	for (let i = 0; i < 300 && !/pid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	return Number(/pid=(\d+)=/.exec(a.text())![1]);
}

test("closing the session kills its shell", async () => {
	const a = await connect("other");
	const pid = await shellPid(a);
	expect(alive(pid)).toBe(true);
	await sessions.close("other");
	for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
	expect(alive(pid)).toBe(false);
	a.sock.close();
});

test("server.stop kills the shells", async () => {
	const a = await connect("main");
	const pid = await shellPid(a);
	expect(alive(pid)).toBe(true);
	server.stop();
	for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
	expect(alive(pid)).toBe(false);
});
