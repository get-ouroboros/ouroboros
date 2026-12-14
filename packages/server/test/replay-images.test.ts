import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import { ImageStore } from "@get-ouroboros/ouroboros-core";
import { base64ImageSize, imageSize } from "../../core/src/image-store.ts";
import { randomLocalhost, startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "../../core/test/fake-backend.ts";

const bytes = (...n: number[]) => Uint8Array.from(n);
const zeros = (n: number) => Array.from({ length: n }, () => 0);
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const png = (w: number, h: number) => bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...ascii("IHDR"), ...be32(w), ...be32(h), 8, 6, 0, 0, 0);

test("imageSize reads PNG, GIF, JPEG and WebP headers", () => {
	expect(imageSize(png(2, 3))).toEqual({ width: 2, height: 3 });
	expect(imageSize(bytes(...ascii("GIF89a"), 5, 0, 7, 0, 0, 0))).toEqual({ width: 5, height: 7 });
	// SOI, an APP0 segment of length 4, then SOF0 (height 9, width 300)
	expect(imageSize(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 9, 1, 44, 1, 1, 0x11, 0))).toEqual({ width: 300, height: 9 });
	const riff = (kind: string, body: number[]) => bytes(...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(kind), 0, 0, 0, 0, ...body, ...zeros(20));
	// VP8X: canvas size minus one, 24-bit little endian
	expect(imageSize(riff("VP8X", [0, 0, 0, 0, 9, 0, 0, 19, 0, 0]))).toEqual({ width: 10, height: 20 });
	// VP8L: signature 0x2f, then 14 bits width-1 and 14 bits height-1
	const bits = (5 - 1) | ((6 - 1) << 14);
	expect(imageSize(riff("VP8L", [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255]))).toEqual({ width: 5, height: 6 });
	// VP8: frame tag (3 bytes), start code, 14-bit width and height
	expect(imageSize(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 11, 0, 12, 0]))).toEqual({ width: 11, height: 12 });
	expect(imageSize(bytes(1, 2, 3))).toBeUndefined();
	expect(imageSize(bytes(0x89, 0x50, 0x4e, 0x47))).toBeUndefined();
});

test("base64ImageSize decodes a long JPEG whole when the SOF is past the prefix", () => {
	// two 60000-byte comment segments push the SOF past the 64 KB prefix
	const com = [0xff, 0xfe, 0xea, 0x60, ...zeros(59998)];
	const jpeg = bytes(0xff, 0xd8, ...com, ...com, 0xff, 0xc0, 0, 11, 8, 0, 4, 0, 6, 1, 1, 0x11, 0);
	expect(base64ImageSize(Buffer.from(jpeg).toString("base64"))).toEqual({ width: 6, height: 4 });
	expect(base64ImageSize("not an image")).toBeUndefined();
});

const session = new Session({
	create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
	parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
	cwd: "/tmp",
	builder: { spec: "claude:opus" },
	simplifier: { spec: "agy:gemini" },
	rounds: 1,
});
const server = startServer({ session, port: 0, host: randomLocalhost(), token: "secret" });
const base = `http://${server.host}:${server.port}`;
afterAll(() => server.stop());
const emit = (e: unknown) => (session as unknown as { emit(e: unknown): void }).emit(e);

const data = Buffer.from(png(2, 3)).toString("base64");
emit({ type: "agent", role: "builder", turn: 1, event: { type: "image", mimeType: "image/png", data } });
emit({ type: "user", role: "builder", text: "look", source: "chat", images: [{ mimeType: "image/png", data }] });

const url = (q: string) => `${base}/event-image?${q}`;

async function connect() {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=secret`, { headers: { Origin: base } } as unknown as string[]);
	const msgs: any[] = [];
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	return { sock, waitFor };
}

test("replay swaps image data for refs and /event-image serves them", async () => {
	const { sock, waitFor } = await connect();
	const replay = await waitFor((m) => m.type === "replay");
	const img = replay.events.find((e: any) => e.type === "agent" && e.event.type === "image").event;
	expect(img).toMatchObject({ mimeType: "image/png", data: "", width: 2, height: 3 });
	const att = replay.events.find((e: any) => e.type === "user" && e.images).images[0];
	expect(att).toMatchObject({ data: "", ref: img.ref, width: 2, height: 3 });
	// the session's own log is untouched
	expect(session.history().some((e: any) => e.type === "agent" && e.event.type === "image" && e.event.data === data)).toBe(true);

	const res = await fetch(url(`token=secret&ref=${img.ref}`));
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("image/png");
	expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
	expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
	expect(Buffer.from(await res.arrayBuffer()).toString("base64")).toBe(data);
	expect((await fetch(url(`ref=${img.ref}`))).status).toBe(401);
	expect((await fetch(url(`token=secret&ref=nope`))).status).toBe(404);
	sock.close();
});

test("a restored transcript's ref-only images are served from the session's image store", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ouro-images-"));
	try {
		const images = new ImageStore(dir);
		const saved = images.putEvent({ type: "agent", role: "builder", turn: 1, event: { type: "image", mimeType: "image/png", data } } as SessionEvent);
		const ref = (saved as { event: { ref: string } }).event.ref;
		const restored = new Session({
			create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd: "/tmp",
			builder: { spec: "claude:opus" },
			rounds: 1,
			images,
			restore: { events: [saved] },
		});
		const srv = startServer({ session: restored, port: 0, host: randomLocalhost(), token: "secret" });
		try {
			const res = await fetch(`http://${srv.host}:${srv.port}/event-image?token=secret&ref=${ref}`);
			expect(res.status).toBe(200);
			expect(Buffer.from(await res.arrayBuffer()).toString("base64")).toBe(data);
		} finally {
			srv.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a rewound event carrying a whole history is sent in replay form", async () => {
	const { sock, waitFor } = await connect();
	await waitFor((m) => m.type === "replay");
	emit({ type: "rewound", role: "builder", mid: "x", events: session.history() });
	const m = await waitFor((x) => x.type === "rewound");
	expect(m.events.find((e: any) => e.type === "agent" && e.event.type === "image").event).toMatchObject({ data: "", width: 2, height: 3 });
	sock.close();
});
