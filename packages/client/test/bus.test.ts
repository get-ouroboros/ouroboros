import { beforeAll, describe, expect, test } from "bun:test";
import { configureConnection, connect, dispatchCustom, isPending, notifySessionEvent, observeMessage, onServerMessage, onSessionEvent, request, RequestRejected, sendCustom } from "../src/index.ts";

/** What the fake socket was sent, in order. */
const sent: { type: string; id?: string }[] = [];

/** The fake socket; the disconnect test drops it and opens it again. */
let socket: WebSocket;

beforeAll(() => {
	// An open socket that records what is sent, so the bus runs without a server.
	socket = { readyState: 1, send: (data: string) => sent.push(JSON.parse(data)), close: () => {} } as unknown as WebSocket;
	configureConnection({ host: "localhost", secure: false, serverAuth: true, createSocket: () => socket });
	connect({ message: () => {}, open: () => {}, close: () => {} });
});

describe("onServerMessage", () => {
	test("every observer of a known type runs, none replacing another", () => {
		const seen: string[] = [];
		const offA = onServerMessage("rejected", () => seen.push("a"));
		const offB = onServerMessage("rejected", () => seen.push("b"));
		observeMessage({ type: "rejected" });
		offA();
		observeMessage({ type: "rejected" });
		offB();
		observeMessage({ type: "rejected" });
		expect(seen).toEqual(["a", "b", "b"]);
	});

	test("one observer throwing does not stop the others", () => {
		const seen: string[] = [];
		const orig = console.error;
		console.error = () => {};
		const off1 = onServerMessage("state", () => {
			throw new Error("boom");
		});
		const off2 = onServerMessage("state", () => seen.push("ok"));
		observeMessage({ type: "state" });
		console.error = orig;
		off1();
		off2();
		expect(seen).toEqual(["ok"]);
	});

	test("a custom type has one handler: the latest registration", () => {
		const seen: string[] = [];
		const offA = onServerMessage("workspace", () => seen.push("a"));
		const offB = onServerMessage("workspace", () => seen.push("b"));
		expect(dispatchCustom({ type: "workspace" })).toBe(true);
		offB();
		expect(dispatchCustom({ type: "workspace" })).toBe(true);
		offA();
		expect(dispatchCustom({ type: "workspace" })).toBe(false);
		expect(seen).toEqual(["b", "a"]);
	});
});

describe("onSessionEvent", () => {
	test("every handler gets each session event until it unregisters", () => {
		const seen: string[] = [];
		const offA = onSessionEvent((e) => seen.push(`a:${e.type}`));
		const offB = onSessionEvent((e) => seen.push(`b:${e.type}`));
		notifySessionEvent({ type: "turn-start" });
		offA();
		notifySessionEvent({ type: "turn-end" });
		offB();
		notifySessionEvent({ type: "agent" });
		expect(seen).toEqual(["a:turn-start", "b:turn-start", "b:turn-end"]);
	});

	test("one handler throwing does not stop the others", () => {
		const seen: string[] = [];
		const orig = console.error;
		console.error = () => {};
		const off1 = onSessionEvent(() => {
			throw new Error("boom");
		});
		const off2 = onSessionEvent((e) => seen.push(e.type));
		notifySessionEvent({ type: "agent" });
		console.error = orig;
		off1();
		off2();
		expect(seen).toEqual(["agent"]);
	});

	test("the state, other server messages and an app's own types are not reported", () => {
		const seen: string[] = [];
		const off = onSessionEvent((e) => seen.push(e.type));
		for (const type of ["state", "replay", "sessions", "workspace", "toString"]) notifySessionEvent({ type });
		off();
		expect(seen).toEqual([]);
	});
});

describe("request ids", () => {
	test("sendCustom sends and returns a generated string id, keeping a given one", () => {
		const id = sendCustom({ type: "ping" });
		expect(typeof id).toBe("string");
		expect(sent.at(-1)).toEqual({ type: "ping", id });
		expect(sendCustom({ type: "ping", id: "mine" })).toBe("mine");
		expect(sendCustom({ type: "ping" })).not.toBe(id);
	});

	test("request resolves with the reply echoing its id", async () => {
		const p = request({ type: "listModels" });
		const id = sent.at(-1)!.id!;
		observeMessage({ type: "models", id: "other" } as never);
		observeMessage({ type: "models", id } as never);
		expect(await p).toEqual({ type: "models", id });
	});

	test("request rejects on rejected with its id, and on disconnect", async () => {
		const p = request({ type: "setWish" });
		const id = sent.at(-1)!.id!;
		dispatchCustom({ type: "rejected", id, message: "no" } as never);
		const err = await p.catch((e) => e);
		expect(err).toBeInstanceOf(RequestRejected);
		expect(err.message).toBe("no");
		const q = request({ type: "setWish" });
		// The socket drops: the bus rejects what is pending without the page telling it. Then it opens again.
		(socket as { readyState: number }).readyState = 3;
		socket.onclose?.(new Event("close") as CloseEvent);
		await expect(q).rejects.toThrow("connection lost");
		(socket as { readyState: number }).readyState = 1;
	});

	test("request rejects with the abort reason and forgets the entry, even with timeoutMs 0", async () => {
		const ac = new AbortController();
		const p = request({ type: "setWish" }, { timeoutMs: 0, signal: ac.signal });
		const id = sent.at(-1)!.id!;
		expect(isPending(id)).toBe(true);
		ac.abort(new Error("gone"));
		await expect(p).rejects.toThrow("gone");
		expect(isPending(id)).toBe(false);
		// A late reply is ignored.
		observeMessage({ type: "ok", id } as never);
	});

	test("an already aborted signal rejects without sending", async () => {
		const n = sent.length;
		await expect(request({ type: "x" }, { signal: AbortSignal.abort(new Error("early")) })).rejects.toThrow("early");
		expect(sent.length).toBe(n);
	});

	test("settling removes the abort listener", async () => {
		const ac = new AbortController();
		const p = request({ type: "y" }, { signal: ac.signal });
		observeMessage({ type: "ok", id: sent.at(-1)!.id! } as never);
		await p;
		ac.abort();
		expect(await p).toMatchObject({ type: "ok" });
	});
});
