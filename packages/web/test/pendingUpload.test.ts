import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
mock.module("../src/transcript.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
const { configureConnection, connect } = await import("@get-ouroboros/ouroboros-client");
const { beginPending, clearPending, connectionLost, dropPending, percent, rejectPending } = await import("../src/pendingUpload.ts");

afterAll(() => GlobalRegistrator.unregister());

// The real connection, over a socket whose buffer and state the tests set.
const socket = { readyState: 1, bufferedAmount: 0, send() {}, close() {} } as Record<string, unknown>;
configureConnection({ host: "h", secure: false, token: "t", createSocket: () => socket as unknown as WebSocket });
connect({ message() {}, open() {}, close() {} });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let log: HTMLElement;
let restored: string[];

beforeEach(() => {
	socket.readyState = 1;
	socket.bufferedAmount = 0;
	document.body.replaceChildren();
	const flash = document.createElement("div");
	flash.id = "flash";
	log = document.createElement("div");
	document.body.append(flash, log);
	restored = [];
});

const start = (text = "hi") => beginPending("builder", log, text, [{ name: "a.zip", size: 2048 }], () => restored.push(text), () => {});
const bubbles = () => [...log.querySelectorAll(".pending")] as HTMLElement[];
const label = (n: HTMLElement) => n.querySelector(".pendingLabel")!.textContent;
const flashed = () => document.getElementById("flash")!.textContent;

describe("percent", () => {
	test("is clamped to 0–100", () => {
		expect(percent(5, 10)).toBe(50);
		expect(percent(-5, 10)).toBe(0);
		expect(percent(20, 10)).toBe(100);
		expect(percent(1, 0)).toBe(0);
	});
});

describe("pending upload bubble", () => {
	test("shows the text and files after a moment, with read progress", async () => {
		const h = start("look at this");
		const [b] = bubbles();
		expect(b!.hidden).toBe(true);
		h.read({ loaded: 1024, total: 2048 });
		await wait(170);
		expect(b!.hidden).toBe(false);
		expect(b!.textContent).toContain("look at this");
		expect(b!.textContent).toContain("a.zip");
		expect(label(b!)).toBe("Reading files… 50%");
		h.cancel();
		expect(bubbles()).toHaveLength(0);
	});

	test("tracks the socket draining, then waits for the echo", async () => {
		const h = start();
		socket.bufferedAmount = 1000;
		h.sent(true);
		socket.bufferedAmount = 400;
		await wait(120);
		expect(label(bubbles()[0]!)).toBe("Uploading… 60%");
		// Another message queued behind it never sends the percentage backwards.
		socket.bufferedAmount = 5000;
		await wait(110);
		expect(label(bubbles()[0]!)).toBe("Uploading… 60%");
		socket.bufferedAmount = 0;
		await wait(110);
		expect(label(bubbles()[0]!)).toBe("Processing…");
		dropPending("builder");
		expect(bubbles()).toHaveLength(0);
		expect(restored).toEqual([]);
	});

	test("a refused send drops the bubble and restores the text", () => {
		start("x").sent(false);
		expect(bubbles()).toHaveLength(0);
		expect(restored).toEqual(["x"]);
	});

	test("a dropped socket while draining fails the upload, even with nothing left buffered", async () => {
		const h = start("y");
		socket.bufferedAmount = 1000;
		h.sent(true);
		socket.readyState = 3;
		socket.bufferedAmount = 0;
		await wait(110);
		expect(bubbles()).toHaveLength(0);
		expect(restored).toEqual(["y"]);
		expect(flashed()).toContain("connection lost");
	});

	test("connectionLost fails unconfirmed uploads but leaves ones still reading", () => {
		const reading = start("r");
		start("p").sent(true); // nothing buffered: straight to processing
		connectionLost();
		expect(restored).toEqual(["p"]);
		expect(bubbles()).toHaveLength(1);
		reading.cancel();
	});

	test("a rejection finds its bubble by request id", () => {
		const a = start("a");
		const b = start("b");
		a.sent(true);
		b.sent(true);
		rejectPending(b.id);
		expect(restored).toEqual(["b"]);
		rejectPending(undefined);
		rejectPending("other");
		expect(bubbles()).toHaveLength(1);
		dropPending("builder");
	});

	test("each send moves its own bubble on, whatever order the reads finish in", () => {
		const a = start("a");
		const b = start("b");
		b.sent(true);
		a.read({ loaded: 1, total: 2 });
		const [na, nb] = bubbles();
		expect(label(na!)).toBe("Reading files… 50%");
		expect(label(nb!)).toBe("Processing…");
		a.cancel();
		dropPending("builder");
	});

	test("clearing the pane forgets its bubbles, so the next echo replaces the right one", () => {
		start("old").sent(true);
		log.replaceChildren();
		clearPending("builder");
		start("new").sent(true);
		dropPending("builder");
		expect(bubbles()).toHaveLength(0);
	});
});
