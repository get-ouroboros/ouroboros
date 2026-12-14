import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { resumeHint } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const session = new Session({
	create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
	parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
	cwd: "/tmp",
	roles: [{ id: "lead", spec: "claude:opus" }],
	rounds: 1,
});
const webDir = mkdtempSync(join(tmpdir(), "ouro-ext-"));
writeFileSync(join(webDir, "index.html"), "<title>Ouroboros</title><h1>Ouroboros</h1>");
const seen: unknown[] = [];
const server = startServer({
	session,
	port: 0,
	token: "t",
	webDir,
	appName: "Sec <Ouro>",
	onConnect: (send, ctx) => send({ type: "workspace", session: ctx.sessionId }),
	onMessage: async (msg, ctx) => {
		if (msg.type === "boom") throw new Error("boom failed");
		if (msg.type === "echo") {
			ctx.reply({ type: "echoed", id: ctx.id });
			ctx.reply({ type: "echoed2" });
			return true;
		}
		if (msg.type !== "setWish") return false;
		seen.push(msg);
		ctx.reply({ type: "wishSet", id: msg.id });
		return true;
	},
});
const base = `http://${server.host}:${server.port}`;
afterAll(() => {
	server.stop();
	rmSync(webDir, { recursive: true, force: true });
});

async function connect() {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=t`, { headers: { Origin: base } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

test("appName titles the served page, escaped", async () => {
	const html = await (await fetch(`${base}/`)).text();
	expect(html).toBe("<title>Sec &#60;Ouro&#62;</title><h1>Sec &#60;Ouro&#62;</h1>");
});

test("onConnect sends after the replay and state", async () => {
	const { sock, msgs, waitFor } = await connect();
	expect(await waitFor((m) => m.type === "workspace")).toEqual({ type: "workspace", session: "main" });
	const types = msgs.map((m) => m.type);
	expect(types.indexOf("workspace")).toBeGreaterThan(types.indexOf("state"));
	sock.close();
});

test("onMessage handles unknown types; unhandled and thrown ones are rejected", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "setWish", id: "w1" }));
	expect(await waitFor((m) => m.type === "wishSet")).toEqual({ type: "wishSet", id: "w1" });
	expect(seen).toEqual([{ type: "setWish", id: "w1" }]);
	sock.send(JSON.stringify({ type: "nope" }));
	expect((await waitFor((m) => m.type === "rejected")).message).toBe('Unknown message type "nope".');
	sock.send(JSON.stringify({ type: "nope", id: "r1" }));
	expect(await waitFor((m) => m.type === "rejected" && m.id === "r1")).toEqual({ type: "rejected", message: 'Unknown message type "nope".', id: "r1" });
	sock.send(JSON.stringify({ type: "echo", id: "r2" }));
	expect(await waitFor((m) => m.type === "echoed")).toEqual({ type: "echoed", id: "r2" });
	expect(await waitFor((m) => m.type === "echoed2")).toEqual({ type: "echoed2", id: "r2" });
	sock.send(JSON.stringify({ type: "boom", id: "r3" }));
	expect(await waitFor((m) => m.type === "rejected" && m.id === "r3")).toEqual({ type: "rejected", message: "boom failed", id: "r3" });
	sock.send("not json");
	expect(await waitFor((m) => m.type === "rejected" && m.id === undefined && /JSON/i.test(m.message))).toBeTruthy();
	sock.send(JSON.stringify({ type: "boom" }));
	expect(await waitFor((m) => m.type === "rejected" && m.message === "boom failed")).toBeTruthy();
	sock.close();
});

test("publish reaches every client", async () => {
	const a = await connect();
	const b = await connect();
	server.publish({ type: "workspace", n: 2 });
	expect(await a.waitFor((m) => m.n === 2)).toBeTruthy();
	expect(await b.waitFor((m) => m.n === 2)).toBeTruthy();
	a.sock.close();
	b.sock.close();
});

test("custom role ids are accepted; unknown ones rejected", async () => {
	const { sock, waitFor } = await connect();
	sock.send(JSON.stringify({ type: "setEffort", role: "lead", effort: "max" }));
	sock.send(JSON.stringify({ type: "setEffort", role: "builder", effort: "max" }));
	expect((await waitFor((m) => m.type === "rejected")).message).toBe('Unknown role "builder".');
	sock.close();
});

test("resumeHint names the app", () => {
	expect(resumeHint("s1")).toBe("To resume this session: ouroboros --resume s1");
	expect(resumeHint("s1", "sec-ouroboros")).toBe("To resume this session: sec-ouroboros --resume s1");
});
