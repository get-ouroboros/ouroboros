import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { ImageStore } from "../src/image-store.ts";
import { loadArchive, loadHistory, SessionStore } from "../src/persist.ts";
import { replayEvents, replayImage } from "../src/replay-images.ts";
import { Session } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";

const root = mkdtempSync(join(tmpdir(), "image-store-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(4), ...be32(2), 8, 6, 0, 0, 0]);
const data = png.toString("base64");

test("put saves the image once under its content ref and get reads it back", () => {
	const dir = join(root, "a");
	const store = new ImageStore(dir);
	const img = { mimeType: "image/png" as const, data };
	const r = store.put(img);
	expect(r).toMatchObject({ mimeType: "image/png", data: "", width: 4, height: 2 });
	expect(r.ref).toMatch(/^[0-9a-f]{32}$/);
	expect(img.data).toBe(data);
	const file = join(dir, `${r.ref}.png`);
	const mtime = statSync(file).mtimeMs;
	expect(store.put({ ...img }).ref).toBe(r.ref);
	expect(new ImageStore(dir).put({ ...img }).ref).toBe(r.ref);
	expect(statSync(file).mtimeMs).toBe(mtime);
	expect(readdirSync(dir)).toEqual([`${r.ref}.png`]);
	const got = store.get(r.ref!)!;
	expect(got.mimeType).toBe("image/png");
	expect(Buffer.from(got.bytes).equals(png)).toBe(true);
});

test("get rejects anything but a well-formed ref", () => {
	const store = new ImageStore(join(root, "b"));
	for (const ref of ["", "../x", "abc", "A".repeat(32), "0".repeat(31), "0".repeat(33), `${"0".repeat(30)}/.`]) expect(store.get(ref)).toBeUndefined();
	expect(store.get("0".repeat(32))).toBeUndefined();
});

test("put leaves empty and unsupported images inline", () => {
	const dir = join(root, "c");
	const store = new ImageStore(dir);
	const empty = { mimeType: "image/png", data: "" };
	const svg = { mimeType: "image/svg+xml", data: "PHN2Zy8+" };
	expect(store.put(empty)).toBe(empty);
	expect(store.put(svg)).toBe(svg);
	expect(existsSync(dir)).toBe(false);
});

const mkSession = (store?: SessionStore, restore?: { events: SessionEvent[] }) =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd: "/tmp",
		builder: { spec: "claude:opus" },
		rounds: 1,
		images: store?.images,
		restore,
	});

test("flushHistory saves images as files, keeps base64 out of history.json and leaves the events alone", () => {
	const dir = join(root, "d");
	const store = new SessionStore({ id: "s1", cwd: "/tmp", roles: { builder: { spec: "claude:opus", sessionId: "x" } } }, dir);
	const events = [
		{ type: "agent", role: "builder", event: { type: "image", mimeType: "image/png", data } },
		{ type: "user", text: "hi", images: [{ mimeType: "image/png", data }] },
	] as unknown as SessionEvent[];
	const before = JSON.stringify(events);
	store.scheduleHistory(() => ({ events }));
	store.flushHistory();
	expect(JSON.stringify(events)).toBe(before);
	const text = readFileSync(join(dir, "s1.history.json"), "utf8");
	expect(text).not.toContain(data);
	const h = loadHistory("s1", dir)!;
	const ev = h.events[0] as { event: { ref: string; width: number; height: number; data: string } };
	expect(ev.event).toMatchObject({ data: "", width: 4, height: 2 });
	expect(readdirSync(join(dir, "images"))).toEqual([`${ev.event.ref}.png`]);

	// restoring keeps the refs through a replay; the image is not in memory, but in the session's store
	const s = mkSession(store, h);
	const replayed = replayEvents(s, s.history());
	expect((replayed[0] as { event: { ref: string } }).event.ref).toBe(ev.event.ref);
	expect(replayImage(s, ev.event.ref)).toBeUndefined();
	const img = s.images!.get(ev.event.ref)!;
	expect(img.mimeType).toBe("image/png");
	expect(Buffer.from(img.bytes).equals(png)).toBe(true);
});

test("archive appends cleared conversations to <id>.archive.json, images saved as files", () => {
	const dir = join(root, "arch");
	const store = new SessionStore({ id: "s2", cwd: "/tmp", roles: { builder: { spec: "claude:opus", sessionId: "sid1" } } }, dir);
	expect(loadArchive("s2", dir)).toBeUndefined();
	store.archive("builder", []);
	expect(loadArchive("s2", dir)).toBeUndefined();
	store.archive("builder", [{ type: "user", role: "builder", text: "one", source: "chat", ts: 5, images: [{ mimeType: "image/png", data }] }]);
	store.archive("simplifier", [{ type: "user", role: "simplifier", text: "two", source: "chat" }]);
	const a = loadArchive("s2", dir)!;
	expect(a.conversations.map((c) => c.role)).toEqual(["builder", "simplifier"]);
	expect(a.conversations[0]).toMatchObject({ sessionId: "sid1", spec: "claude:opus", events: [{ text: "one", ts: 5 }] });
	expect(Date.parse(a.conversations[0]!.clearedAt)).toBeGreaterThan(0);
	expect(a.conversations[1]!.sessionId).toBeUndefined();
	expect(readFileSync(join(dir, "s2.archive.json"), "utf8")).not.toContain(data);
});
