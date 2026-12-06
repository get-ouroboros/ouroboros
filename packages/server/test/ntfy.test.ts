import { afterEach, expect, test } from "bun:test";
import { publishNtfy } from "../src/ntfy.ts";

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true);
});

function fake(status = 200, body: unknown = { id: "x" }) {
	const got: { path: string; headers: Headers; body: any }[] = [];
	const srv = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			got.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.json() });
			return Response.json(body, { status });
		},
	});
	servers.push(srv);
	return { got, origin: `http://127.0.0.1:${srv.port}` };
}

test("posts JSON to the server's base with the topic in the body", async () => {
	const f = fake();
	await publishNtfy({ url: `${f.origin}/abc`, token: "" }, { title: "Héllo ✓", message: "Body\nline", priority: 4, click: "https://x/y", tags: ["warning"] });
	expect(f.got).toHaveLength(1);
	expect(f.got[0]!.path).toBe("/");
	expect(f.got[0]!.headers.get("content-type")).toBe("application/json");
	expect(f.got[0]!.headers.get("authorization")).toBeNull();
	expect(f.got[0]!.body).toEqual({ topic: "abc", title: "Héllo ✓", message: "Body\nline", priority: 4, click: "https://x/y", tags: ["warning"] });
});

test("omits undefined fields and sends the token as a Bearer", async () => {
	const f = fake();
	await publishNtfy({ url: `${f.origin}/abc`, token: "tk_1" }, { title: "t", message: "m" });
	expect(f.got[0]!.body).toEqual({ topic: "abc", title: "t", message: "m" });
	expect(f.got[0]!.headers.get("authorization")).toBe("Bearer tk_1");
});

test("a subpath server posts to its own base", async () => {
	const f = fake();
	await publishNtfy({ url: `${f.origin}/ntfy/topic`, token: "" }, { title: "t", message: "m" });
	expect(f.got[0]!.path).toBe("/ntfy/");
	expect(f.got[0]!.body.topic).toBe("topic");
});

test("long messages are cut to 4000 bytes on a character boundary; long titles to 250 characters", async () => {
	const f = fake();
	await publishNtfy({ url: `${f.origin}/abc`, token: "" }, { title: "t".repeat(400), message: "€".repeat(2000) });
	const { message, title } = f.got[0]!.body;
	expect(new TextEncoder().encode(message).length).toBeLessThanOrEqual(4000);
	expect(message.endsWith("…")).toBe(true);
	expect(message).not.toContain("�");
	expect(message.slice(0, -1)).toBe("€".repeat(message.length - 1));
	expect([...title]).toHaveLength(250);
});

test("a refusal throws with the status and ntfy's error", async () => {
	const f = fake(403, { code: 40301, error: "forbidden" });
	await expect(publishNtfy({ url: `${f.origin}/abc`, token: "" }, { title: "t", message: "m" })).rejects.toThrow(/403.*forbidden/);
});

test("an unreachable server throws a readable error", async () => {
	await expect(publishNtfy({ url: "http://127.0.0.1:1/abc", token: "" }, { title: "t", message: "m" })).rejects.toThrow(/Could not reach ntfy/);
});
