import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Session } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { startServer } from "../src/server.ts";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const session = new Session({
	create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
	parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
	cwd: "/tmp",
	builder: { spec: "claude:opus" },
	simplifier: { spec: "agy:gemini" },
	rounds: 1,
});

const dir = mkdtempSync(join(tmpdir(), "ouro-comp-"));
const big = "console.log('hello compression');\n".repeat(200);
const hashed = "assets/app-AbCd1234.js";
let srv: ReturnType<typeof startServer>;
let base: string;

beforeAll(async () => {
	await Bun.write(`${dir}/index.html`, "<title>x</title><h1>x</h1>");
	await Bun.write(`${dir}/${hashed}`, big);
	await Bun.write(`${dir}/assets/plain.js`, big);
	await Bun.write(`${dir}/assets/pic.png`, big);
	await Bun.write(`${dir}/assets/tiny.js`, "x=1");
	await Bun.write(`${dir}/assets/pre.js`, big);
	await Bun.write(`${dir}/assets/pre.js.br`, "PRECOMPRESSED-BR");
	await Bun.write(`${dir}/assets/pre.js.gz`, "PRECOMPRESSED-GZ");
	await Bun.write(`${dir}/assets/ch.js`, big);
	await Bun.write(`${dir}/assets/fresh.js`, big);
	srv = startServer({ session, port: 0, token: "secret", webDir: dir });
	base = `http://${srv.host}:${srv.port}`;
});
afterAll(() => {
	srv.stop();
	rmSync(dir, { recursive: true, force: true });
});

const get = (path: string, enc?: string) => fetch(`${base}/${path}`, { headers: enc === undefined ? {} : { "accept-encoding": enc }, decompress: false } as RequestInit);

test("br is preferred when both are accepted, and round-trips", async () => {
	const res = await get(hashed, "gzip, br");
	expect(res.headers.get("content-encoding")).toBe("br");
	expect(res.headers.get("content-type")).toContain("javascript");
	expect(res.headers.get("vary")).toContain("Accept-Encoding");
	expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(big);
});

test("gzip when only gzip is accepted", async () => {
	const res = await get("assets/plain.js", "gzip;q=0.5");
	expect(res.headers.get("content-encoding")).toBe("gzip");
	expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(big);
});

test("identity without Accept-Encoding, with q=0 exclusions, but * counts", async () => {
	for (const enc of [undefined, "", "br;q=0, gzip;q=0", "deflate"]) {
		const res = await get("assets/plain.js", enc);
		expect(res.headers.get("content-encoding")).toBeNull();
		expect(res.headers.get("vary")).toContain("Accept-Encoding");
		expect(await res.text()).toBe(big);
	}
	expect((await get("assets/plain.js", "br;q=0, *")).headers.get("content-encoding")).toBe("gzip");
	expect((await get("assets/plain.js", "*")).headers.get("content-encoding")).toBe("br");
	// gzip;q=0 is not undone by *, and the client's weights decide.
	expect((await get("assets/plain.js", "br;q=0, gzip;q=0, *")).headers.get("content-encoding")).toBeNull();
	expect((await get("assets/plain.js", "gzip;q=1, br;q=0.1")).headers.get("content-encoding")).toBe("gzip");
	expect((await get("assets/plain.js", "gzip, br")).headers.get("content-encoding")).toBe("br");
});

test("no Vary or encoding for incompressible types, tiny files", async () => {
	const png = await get("assets/pic.png", "br");
	expect(png.headers.get("vary")).toBeNull();
	expect(png.headers.get("content-encoding")).toBeNull();
	const tiny = await get("assets/tiny.js", "br");
	expect(tiny.headers.get("content-encoding")).toBeNull();
	expect(await tiny.text()).toBe("x=1");
});

test("a precompressed sibling is used", async () => {
	const br = await get("assets/pre.js", "br, gzip");
	expect(br.headers.get("content-encoding")).toBe("br");
	expect(await br.text()).toBe("PRECOMPRESSED-BR");
	const g = await get("assets/pre.js", "gzip");
	expect(await g.text()).toBe("PRECOMPRESSED-GZ");
});

test("the cache is invalidated when the file changes", async () => {
	expect(brotliDecompressSync(Buffer.from(await (await get("assets/ch.js", "br")).arrayBuffer())).toString()).toBe(big);
	const next = "console.log('changed');\n".repeat(300);
	await Bun.write(`${dir}/assets/ch.js`, next);
	utimesSync(`${dir}/assets/ch.js`, new Date(), new Date(Date.now() + 5000));
	expect(brotliDecompressSync(Buffer.from(await (await get("assets/ch.js", "br")).arrayBuffer())).toString()).toBe(next);
});

test("concurrent first requests all get a valid body", async () => {
	// fresh.js is requested nowhere else, so all five race the first compression.
	const all = await Promise.all(Array.from({ length: 5 }, () => get("assets/fresh.js", "gzip")));
	for (const r of all) expect(gunzipSync(Buffer.from(await r.arrayBuffer())).toString()).toBe(big);
});

test("hashed assets are immutable; index.html and unhashed files stay no-store", async () => {
	expect((await get(hashed)).headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	expect((await get("")).headers.get("cache-control")).toBe("no-store");
	expect((await get("assets/plain.js")).headers.get("cache-control")).toBe("no-store");
});

test("pageHeaders can override Cache-Control but not drop Content-Encoding or Vary", async () => {
	const s = startServer({
		session, port: 0, token: "secret", webDir: dir,
		pageHeaders: (h) => {
			const { "Cache-Control": _c, ...rest } = h;
			return { ...rest, "Cache-Control": "max-age=5", "Content-Encoding": "identity", Vary: "Origin" };
		},
	});
	try {
		const res = await fetch(`http://${s.host}:${s.port}/${hashed}`, { headers: { "accept-encoding": "br" }, decompress: false } as RequestInit);
		expect(res.headers.get("cache-control")).toBe("max-age=5");
		expect(res.headers.get("content-encoding")).toBe("br");
		expect(res.headers.get("vary")).toContain("Accept-Encoding");
		expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(big);
		const plain = await fetch(`http://${s.host}:${s.port}/${hashed}`, { headers: { "accept-encoding": "identity" }, decompress: false } as RequestInit);
		expect(plain.headers.get("content-encoding")).toBeNull();
		expect(await plain.text()).toBe(big);
	} finally {
		s.stop();
	}
});

test("pageHeaders sees index.html's Content-Type without appName or authenticate", async () => {
	const seen: (string | undefined)[] = [];
	const s = startServer({ session, port: 0, token: "secret", webDir: dir, pageHeaders: (h, f) => (f === "index.html" && seen.push(h["Content-Type"]), h) });
	try {
		const res = await fetch(`http://${s.host}:${s.port}/`);
		expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(res.headers.get("vary")).toContain("Accept-Encoding");
		expect(seen).toEqual(["text/html; charset=utf-8"]);
	} finally {
		s.stop();
	}
});
