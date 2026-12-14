// The application layer driven with plain objects: no sockets, no HTTP.
import { expect, test } from "bun:test";
import { Session, SessionManager } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";
import { createApp, type AppClient, type AppOptions } from "../src/index.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

/** A client that records what it is sent. */
const fakeClient = (principal?: string, sessionId = "main") => {
	let open = true;
	const msgs: any[] = [];
	const closed: Array<[number | undefined, string | undefined]> = [];
	const client: AppClient = {
		...(principal !== undefined && { principal }),
		sessionId,
		send: (text) => void msgs.push(JSON.parse(text)),
		isOpen: () => open,
		close: (code, reason) => {
			open = false;
			closed.push([code, reason]);
		},
	};
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(5);
		return msgs.find(pred);
	};
	return { client, msgs, closed, waitFor };
};

const launch = (extra: Partial<AppOptions> = {}) => {
	let n = 0;
	const sessions = new SessionManager((_id, _peers, cwd) => newSession(cwd), () => `s${++n}`);
	sessions.add("main", () => newSession());
	const app = createApp({ sessions, token: "t", port: () => 1, ...extra });
	return { app, sessions };
};

test("connect sends replay, state, sessions, version in order, then the optional messages", () => {
	const { app } = launch({ version: "1.2.3", links: () => [{ label: "Admin", href: "/admin" }] });
	const c = fakeClient();
	expect(app.connect(c.client)).toBe(true);
	expect(c.msgs.map((m) => m.type)).toEqual(["replay", "state", "sessions", "version", "links"]);
	expect(c.msgs[0].sessionId).toBe("main");
	app.stop();
});

test("a message with a non-string id is rejected; a string id is echoed in replies", async () => {
	const { app } = launch();
	const c = fakeClient();
	app.connect(c.client);
	app.message(c.client, JSON.stringify({ type: "active", id: 5 }));
	expect(c.msgs.at(-1)).toEqual({ type: "rejected", message: "A message's `id` must be a string." });
	app.message(c.client, "not json");
	expect(c.msgs.at(-1).type).toBe("rejected");
	app.message(c.client, JSON.stringify({ type: "nope", id: "a1" }));
	expect(await c.waitFor((m) => m.id === "a1")).toEqual({ type: "rejected", message: 'Unknown message type "nope".', id: "a1" });
	app.message(c.client, JSON.stringify({ type: "newSession", id: "a2" }));
	expect(await c.waitFor((m) => m.type === "sessionCreated")).toMatchObject({ id: "s1" }) // it carries its own `id`, which a reply keeps;
	app.stop();
});

test("a hosted app refuses host-wide messages", async () => {
	const { app } = launch({ hosted: true, onMessage: () => true });
	const c = fakeClient();
	app.connect(c.client);
	app.message(c.client, JSON.stringify({ type: "restart", id: "r" }));
	expect(c.msgs.at(-1)).toEqual({ type: "rejected", message: '"restart" is not available on this server.', id: "r" });
	app.message(c.client, JSON.stringify({ type: "newSession", cwd: "/tmp" }));
	expect(c.msgs.at(-1).message).toContain("cwd");
	app.stop();
});

test("authorizeMessage keeps arrival order with an async hook and drops verdicts after disconnect", async () => {
	const seen: string[] = [];
	const gates = new Map<string, () => void>();
	const { app } = launch({
		authorizeMessage: (m) => new Promise((resolve) => gates.set(String(m.id), () => resolve(undefined))),
		onMessage: (m: any) => (seen.push(m.id), true),
	});
	const c = fakeClient();
	app.connect(c.client);
	app.message(c.client, JSON.stringify({ type: "custom", id: "1" }));
	app.message(c.client, JSON.stringify({ type: "custom", id: "2" }));
	await Bun.sleep(10);
	expect([...gates.keys()]).toEqual(["1"]); // the second waits for the first
	gates.get("1")!();
	await Bun.sleep(10);
	gates.get("2")!();
	await Bun.sleep(10);
	expect(seen).toEqual(["1", "2"]);
	// A verdict after the client left is dropped.
	app.message(c.client, JSON.stringify({ type: "custom", id: "3" }));
	await Bun.sleep(10);
	app.disconnect(c.client);
	gates.get("3")!();
	await Bun.sleep(10);
	expect(seen).toEqual(["1", "2"]);
	app.stop();
});

test("authorizeMessage can refuse or rewrite", async () => {
	const seen: string[] = [];
	const { app } = launch({
		authorizeMessage: (m) => (m.id === "no" ? false : m.id === "rw" ? { type: "rewritten" } : true),
		onMessage: (m: any) => (seen.push(m.type), true),
	});
	const c = fakeClient();
	app.connect(c.client);
	app.message(c.client, JSON.stringify({ type: "custom", id: "no" }));
	expect(c.msgs.at(-1)).toEqual({ type: "rejected", message: "Not allowed.", id: "no" });
	app.message(c.client, JSON.stringify({ type: "custom", id: "rw" }));
	await Bun.sleep(10);
	expect(seen).toEqual(["rewritten"]);
	app.stop();
});

test("publish reaches every client, or only one user's clients", () => {
	const t = launch({ authenticated: true });
	t.sessions.create(undefined, "alice");
	t.sessions.create(undefined, "bob");
	const aId = t.sessions.all("alice")[0]!.id;
	const bId = t.sessions.all("bob")[0]!.id;
	const ca = fakeClient("alice", aId);
	const cb = fakeClient("bob", bId);
	t.app.connect(ca.client);
	t.app.connect(cb.client);
	const [ma, mb] = [ca.msgs.length, cb.msgs.length];
	t.app.publish({ type: "hello" }, "alice");
	expect(ca.msgs.slice(ma).map((m) => m.type)).toEqual(["hello"]);
	expect(cb.msgs.slice(mb)).toEqual([]);
	t.app.publish({ type: "all" });
	expect(ca.msgs.at(-1).type).toBe("all");
	expect(cb.msgs.at(-1).type).toBe("all");
	t.app.disconnect(ca.client);
	t.app.publish({ type: "later" });
	expect(ca.msgs.at(-1).type).toBe("all");
	t.app.stop();
});

test("a client whose sessions are gone is refused on connect and closed", () => {
	const { app } = launch({ authenticated: true });
	const c = fakeClient("nobody", "x");
	expect(app.connect(c.client)).toBe(false);
	expect(c.closed.length).toBe(1);
	app.disconnect(c.client);
	app.stop();
});

test("remoteAuthority is undefined without a proxy hostname, and leaves out port 443", () => {
	expect(launch().app.remoteAuthority(4317)).toBeUndefined();
	const { app } = launch({ remote: { hostname: "Box.tail1.ts.net" } });
	expect(app.remoteAuthority(4317)).toBe("box.tail1.ts.net:4317");
	expect(app.remoteAuthority(443)).toBe("box.tail1.ts.net");
	app.stop();
});

test("a throwing onDisconnect neither skips the other extensions nor keeps the client subscribed", () => {
	const seen: string[] = [];
	let publish: (topic: string, msg: unknown) => void = () => {};
	const { app } = launch({
		extensions: [
			(host) => {
				publish = host.publish;
				return {
					onConnect: (c) => c.subscribe("news"),
					onDisconnect: () => {
						throw new Error("boom");
					},
				};
			},
			() => ({ onDisconnect: () => void seen.push("second") }),
		],
	});
	const c = fakeClient();
	app.connect(c.client);
	publish("news", { type: "news", n: 1 });
	expect(c.msgs.filter((m) => m.type === "news")).toHaveLength(1);
	const orig = console.error;
	console.error = () => {};
	try {
		app.disconnect(c.client);
	} finally {
		console.error = orig;
	}
	expect(seen).toEqual(["second"]);
	publish("news", { type: "news", n: 2 });
	expect(c.msgs.filter((m) => m.type === "news")).toHaveLength(1);
	app.stop();
});
