import { expect, test } from "bun:test";
import { randomLocalhost, startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import { SessionManager } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const launch = (extra: Partial<Parameters<typeof startServer>[0]> = {}) => {
	const sessions = new SessionManager((_id, _peers, cwd) => newSession(cwd), () => `s${Math.random()}`);
	sessions.add("main", () => newSession());
	const srv = startServer({ sessions, port: 0, host: randomLocalhost(), ...extra });
	const open = async (user?: string) => {
		const q = extra.authenticate ? "" : `?token=${srv.token}`;
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws${q}`, { headers: { Origin: `http://${srv.host}:${srv.port}`, ...(user && { "x-user": user }) } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		// "sessions" is sent right before links; give a sync or async links message time to arrive.
		for (let i = 0; i < 300 && !msgs.some((m) => m.type === "sessions"); i++) await Bun.sleep(10);
		await Bun.sleep(100);
		return { sock, msgs };
	};
	return { srv, open };
};

const auth = (req: Request) => req.headers.get("x-user") ?? undefined;

test("links are sent per principal", async () => {
	const t = launch({ authenticate: auth as never, links: (p) => (p === "admin" ? [{ label: "Admin", href: "/admin" }, { label: "Sign out", href: "/logout", method: "post" }] : [{ label: "Courses", href: "/courses", method: "get" }]) });
	try {
		const a = await t.open("admin");
		const b = await t.open("bob");
		expect(a.msgs.find((m) => m.type === "links").links).toEqual([{ label: "Admin", href: "/admin" }, { label: "Sign out", href: "/logout", method: "post" }]);
		expect(b.msgs.find((m) => m.type === "links").links).toEqual([{ label: "Courses", href: "/courses" }]);
		a.sock.close();
		b.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("async links are sent once resolved, an empty list too", async () => {
	const t = launch({ links: async () => (await Bun.sleep(30), []) });
	try {
		const c = await t.open();
		expect(c.msgs.filter((m) => m.type === "links")).toEqual([{ type: "links", links: [] }]);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("invalid links are dropped", async () => {
	const bad = ["https://evil", "//evil", "/\\evil", "javascript:alert(1)", " /x", "/a b", "", "/a\nb"];
	const t = launch({ links: () => [...bad.map((href) => ({ label: "x", href })), { label: "", href: "/ok" }, { label: "Ok", href: "/ok" }] as never });
	try {
		const c = await t.open();
		expect(c.msgs.find((m) => m.type === "links").links).toEqual([{ label: "Ok", href: "/ok" }]);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("no links message without the option", async () => {
	const t = launch();
	try {
		const c = await t.open();
		expect(c.msgs.some((m) => m.type === "links")).toBe(false);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("a throwing or rejecting links sends nothing and keeps the connection", async () => {
	for (const links of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }]) {
		const t = launch({ links });
		const err = console.error;
		console.error = () => {};
		try {
			const c = await t.open();
			expect(c.msgs.some((m) => m.type === "links")).toBe(false);
			expect(c.sock.readyState).toBe(1);
			c.sock.close();
		} finally {
			console.error = err;
			t.srv.stop();
		}
	}
});

test("placement passes through only as \"top\"", async () => {
	const t = launch({ links: () => [{ label: "A", href: "/a", placement: "top" }, { label: "B", href: "/b", placement: "foot" }, { label: "C", href: "/c", placement: "side" }, { label: "D", href: "/d", placement: 5 }] as never });
	try {
		const c = await t.open();
		expect(c.msgs.find((m) => m.type === "links").links).toEqual([{ label: "A", href: "/a", placement: "top" }, { label: "B", href: "/b" }, { label: "C", href: "/c" }, { label: "D", href: "/d" }]);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("appearance passes through only as \"button\"", async () => {
	const t = launch({ links: () => [{ label: "A", href: "/a", appearance: "button" }, { label: "B", href: "/b", appearance: "link" }, { label: "C", href: "/c", appearance: "pill" }] as never });
	try {
		const c = await t.open();
		expect(c.msgs.find((m) => m.type === "links").links).toEqual([{ label: "A", href: "/a", appearance: "button" }, { label: "B", href: "/b" }, { label: "C", href: "/c" }]);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});
