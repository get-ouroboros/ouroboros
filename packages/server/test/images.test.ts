import { expect, test } from "bun:test";
import { base64Bytes, parseImages } from "../../core/src/images.ts";
import { startServer } from "../src/server.ts";
import { Session } from "@get-ouroboros/ouroboros-core";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import { MAX_IMAGE_BYTES, MAX_IMAGES, type BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend, noTs } from "../../core/test/fake-backend.ts";

const PNG = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
const JPG = { mimeType: "image/jpeg" as const, data: "/9j/4AAQ" };

function setup() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd: "/tmp",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events };
}

test("parseImages accepts the allowed types and rejects bad ones", () => {
	expect(parseImages(undefined)).toBeUndefined();
	expect(parseImages([])).toBeUndefined();
	expect(parseImages([{ ...PNG, extra: 1 }])).toEqual([PNG]);
	expect(() => parseImages("x")).toThrow(/must be a list/);
	expect(() => parseImages([{ mimeType: "image/svg+xml", data: "AAAA" }])).toThrow(/unsupported type/);
	expect(() => parseImages([{ mimeType: "image/png", data: "not base64!" }])).toThrow(/not valid base64/);
	expect(() => parseImages(Array.from({ length: MAX_IMAGES + 1 }, () => ({ ...PNG })))).toThrow(/Too many images/);
	const big = "A".repeat(Math.ceil(((MAX_IMAGE_BYTES + 3) * 4) / 3 / 4) * 4);
	expect(base64Bytes(big)).toBeGreaterThan(MAX_IMAGE_BYTES);
	expect(() => parseImages([PNG, { mimeType: "image/webp", data: big }])).toThrow(/Image 2 is 5\.0 MB; the limit is 5 MB/);
});

test("chat forwards images to the backend and shows them in the user event", async () => {
	const { session, builder, events } = setup();
	await session.chat("builder", "what is this?", [PNG]);
	expect(builder.sentImages).toEqual([[PNG]]);
	expect(events.find((e) => e.type === "user")).toEqual({ type: "user", role: "builder", text: "what is this?", source: "chat", images: [PNG] });
	// Images alone are a message.
	await session.chat("builder", "", [JPG]);
	expect(builder.prompts.at(-1)).toBe("");
	expect(builder.sentImages.at(-1)).toEqual([JPG]);
});

test("a backend without image support rejects before anything is sent", async () => {
	const { session, simplifier, events } = setup();
	simplifier.imageSupport = false;
	await expect(session.chat("simplifier", "look", [PNG])).rejects.toThrow(/agy:gemini\) does not accept images/);
	expect(simplifier.prompts).toEqual([]);
	expect(events.some((e) => e.type === "user")).toBe(false);
	await expect(session.startLoop("x", [PNG])).resolves.toBeUndefined(); // the builder (claude) can
});

test("steers carry images, injected or queued for the next prompt", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang", "ok"];
	const running = session.chat("builder", "build");
	await session.steer("builder", "like this", [PNG]);
	expect(builder.steeredImages).toEqual([[PNG]]);
	expect(events.find((e) => e.type === "user" && e.source === "steer")).toMatchObject({ queued: false, images: [PNG] });

	builder.canSteer = false;
	await session.steer("builder", "", [JPG]);
	await session.sendNow("builder");
	await running;
	expect(builder.prompts.at(-1)).toBe("Note from the user, sent while you were working:\n(images only) [1 image attached]");
	expect(builder.sentImages.at(-1)).toEqual([JPG]);
});

test("a loop's task images go with the build prompt only", async () => {
	const { session, builder, simplifier } = setup();
	builder.replies = ["built", "applied"];
	simplifier.replies = ["1. cut x"];
	await session.startLoop("make it look like this", [PNG]);
	expect(builder.sentImages).toEqual([[PNG], undefined]);
	expect(simplifier.sentImages).toEqual([undefined]);
	// An images-only task still starts the loop.
	await session.startLoop("", [JPG]);
	expect(builder.prompts.at(-3)).toBe("See the attached image.");
});

test("images over the WebSocket reach the backend; invalid ones come back as rejected", async () => {
	const { session, builder } = setup();
	const server = startServer({ session, port: 0, token: "t" });
	try {
		const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=t`, {
			headers: { Origin: `http://${server.host}:${server.port}` },
		} as unknown as string[]);
		const msgs: any[] = [];
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 200 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));

		// A large (4 MB) image fits in one WebSocket message.
		const big = { mimeType: "image/png", data: "A".repeat(5_592_404) /* 4 MB decoded */ };
		sock.send(JSON.stringify({ type: "chat", role: "builder", text: "see", images: [big] }));
		const user = await waitFor((m) => m.type === "user");
		expect(user.images[0].data.length).toBe(big.data.length);
		expect(await waitFor((m) => m.type === "turn-end")).toBeTruthy();
		expect(builder.sentImages[0]![0]!.data.length).toBe(big.data.length);

		sock.send(JSON.stringify({ type: "chat", role: "builder", text: "x", images: [{ mimeType: "image/bmp", data: "AAAA" }] }));
		expect((await waitFor((m) => m.type === "rejected")).message).toMatch(/unsupported type "image\/bmp"/);
		sock.close();
	} finally {
		server.stop();
	}
});

