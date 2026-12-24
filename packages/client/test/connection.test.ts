import { afterAll, describe, expect, test } from "bun:test";
import { canConnect, configureConnection, connect, isOnline, onNotice, onSessionSwitch, onSocketChange, send, sessionId, switchSession, token, wsUrl } from "../src/connection.ts";

/** A socket the test drives by hand. */
class FakeSocket {
	static all: FakeSocket[] = [];
	readyState = 0;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onmessage: ((m: { data: string }) => void) | null = null;
	constructor(readonly url: string) {
		FakeSocket.all.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	drop() {
		this.readyState = 3;
		this.onclose?.();
	}
}

/** A message whose serialization throws `error`, as JSON.stringify does past the longest string. */
const failing = (error: Error) =>
	({
		type: "listModels",
		toJSON() {
			throw error;
		},
	}) as const;

const handlers = { message: () => {}, open: () => {}, close: () => {}, switched: () => events.push("switched") };
const events: string[] = [];

// Every test file in the process shares the connection, so leave it offline with no session on show. Switching from a
// placeholder session (never the one on show, so it always reconnects) detaches the last test's socket and cancels a
// pending retry; the new socket never opens.
afterAll(() => {
	configureConnection({ host: "h", secure: false, sessionId: "placeholder", createSocket: (url) => new FakeSocket(url) as unknown as WebSocket });
	switchSession(undefined);
	expect(isOnline()).toBe(false);
	expect(sessionId).toBeUndefined();
});

test("the ws URL omits the token when there is none", () => {
	expect(wsUrl("ws", "h:1", null)).toBe("ws://h:1/ws");
	expect(wsUrl("wss", "h:1", "a b", "s1")).toBe("wss://h:1/ws?token=a+b&session=s1");
	expect(wsUrl("ws", "h:1", null, "s1")).toBe("ws://h:1/ws?session=s1");
});

describe("connection", () => {
	test("configureConnection sets the token, canConnect and the session; the socket URL follows", () => {
		configureConnection({ host: "h:1", secure: true, token: "t", sessionId: "s1", createSocket: (url) => new FakeSocket(url) as unknown as WebSocket });
		expect(token).toBe("t");
		expect(canConnect).toBe(true);
		expect(sessionId).toBe("s1");
		connect(handlers);
		expect(FakeSocket.all.at(-1)!.url).toBe("wss://h:1/ws?token=t&session=s1");
	});

	test("a page with neither token nor server auth cannot connect", () => {
		configureConnection({ host: "h", secure: false });
		expect(canConnect).toBe(false);
		configureConnection({ host: "h", secure: false, serverAuth: true });
		expect(canConnect).toBe(true);
	});

	test("socket changes follow the socket, after the open and close handlers; send refuses with a notice while offline", () => {
		configureConnection({ host: "h", secure: false, token: "t", createSocket: (url) => new FakeSocket(url) as unknown as WebSocket });
		const status: string[] = [];
		const notices: string[] = [];
		const offStatus = onSocketChange((online) => status.push(online ? "online" : "offline"));
		const offNotice = onNotice((t) => notices.push(t));
		connect({ ...handlers, open: () => status.push("open"), close: () => status.push("close") });
		const sock = FakeSocket.all.at(-1)!;
		expect(send({ type: "listModels" })).toBe(false);
		expect(notices).toEqual(["Not connected."]);
		sock.open();
		expect(isOnline()).toBe(true);
		expect(send({ type: "listModels" })).toBe(true);
		expect(sock.sent).toEqual([JSON.stringify({ type: "listModels" })]);
		sock.drop();
		expect(status).toEqual(["open", "online", "close", "offline"]);
		expect(isOnline()).toBe(false);
		offStatus();
		offNotice();
	});

	test("a message too long to serialize is refused with a notice; other errors are thrown", () => {
		configureConnection({ host: "h", secure: false, token: "t", createSocket: (url) => new FakeSocket(url) as unknown as WebSocket });
		const notices: string[] = [];
		const offNotice = onNotice((t) => notices.push(t));
		connect(handlers);
		const sock = FakeSocket.all.at(-1)!;
		sock.open();
		expect(send(failing(new RangeError("Invalid string length")))).toBe(false);
		expect(notices).toEqual(["The message is too large to send; attach fewer or smaller files."]);
		expect(() => send(failing(new TypeError("cycle")))).toThrow("cycle");
		expect(sock.sent).toEqual([]);
		offNotice();
	});

	test("switchSession tells the page, runs `switched` first, and reconnects for the new session", () => {
		configureConnection({ host: "h", secure: false, token: "t", sessionId: "a", createSocket: (url) => new FakeSocket(url) as unknown as WebSocket });
		connect(handlers);
		FakeSocket.all.at(-1)!.open();
		events.length = 0;
		const off = onSessionSwitch((id) => events.push(`url:${id}`));
		switchSession("b");
		expect(events).toEqual(["switched", "url:b"]);
		expect(sessionId).toBe("b");
		expect(FakeSocket.all.at(-1)!.url).toContain("session=b");
		// Already showing it and online: nothing happens.
		FakeSocket.all.at(-1)!.open();
		events.length = 0;
		switchSession("b");
		expect(events).toEqual([]);
		off();
	});
});
