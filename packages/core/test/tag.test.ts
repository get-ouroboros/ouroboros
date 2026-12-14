import { expect, test } from "bun:test";
import { Session, tagPrompt, type SessionEvent } from "../src/session.ts";
import type { AgentEvent, BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

const parseSpec = (spec: string) => {
	const [kind, model] = spec.split(":") as [BackendKind, string];
	return { kind, model };
};

function setup() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus", effort: "low" },
		simplifier: { spec: "agy:gemini" },
		rounds: 2,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	const [builder, simplifier] = created as [FakeBackend, FakeBackend];
	return { session, builder, simplifier, events, created };
}

const userTexts = (events: SessionEvent[]) => events.filter((e) => e.type === "user").map((e) => (e as { text: string }).text);

test("/tag sends the prompt, the transcript shows what was typed", async () => {
	const { session, builder, events } = setup();
	await session.chat("builder", "/tag");
	await session.chat("builder", " /tag v2.0.0 ");
	expect(builder.prompts).toEqual([tagPrompt(false), tagPrompt(false, "v2.0.0")]);
	expect(builder.prompts[1]).toContain("v2.0.0");
	expect(builder.prompts[0]).not.toContain("v2.0.0");
	expect(userTexts(events)).toEqual(["/tag", " /tag v2.0.0 "]);
	expect(events.filter((e) => e.type === "turn-end")).toHaveLength(2);
});

test("/tag push and /tag push <name> send the push variant", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "/tag push");
	await session.chat("builder", "/tag push v1.2.3");
	expect(builder.prompts).toEqual([tagPrompt(true), tagPrompt(true, "v1.2.3")]);
	for (const p of builder.prompts) {
		expect(p).toMatch(/don't retry it/);
		expect(p).toMatch(/Don't delete the local tag/);
		expect(p).toMatch(/exact command the user can run/);
		expect(p).toContain("labeled `sh` (```sh)");
		expect(p).toMatch(/never use `--tags`/i);
	}
	expect(builder.prompts[1]).toContain("v1.2.3");
	expect(tagPrompt(false)).toMatch(/Don't push anything/);
});

const bashTag = (onEvent: (e: AgentEvent) => void) => {
	onEvent({ type: "tool", id: "t1", name: "Bash", summary: "git tag -a v1.0.0 -m release", status: "started" });
	onEvent({ type: "tool", id: "t1", name: "Bash", summary: "git tag -a v1.0.0 -m release", status: "completed", output: "" });
	onEvent({ type: "tool", id: "t2", name: "Bash", summary: "git push origin refs/tags/v1.0.0", status: "started" });
};
const final = "Tag v1.0.0 was created locally but not pushed. Run: git push origin refs/tags/v1.0.0";

async function expectCleanEnd(session: Session, builder: FakeBackend, events: SessionEvent[]) {
	expect(events.filter((e) => e.type === "error")).toEqual([]);
	expect(events.filter((e) => e.type === "turn-end")).toMatchObject([{ role: "builder", stopReason: "end_turn" }]);
	expect(session.snapshot().busy).toBe(false);
	expect(builder.prompts).toEqual([tagPrompt(true)]);
	await session.chat("builder", "thanks");
	expect(builder.prompts).toEqual([tagPrompt(true), "thanks"]);
}

test("a push the permission check declines ends the turn normally, with no retry turn", async () => {
	const { session, builder, events } = setup();
	builder.replies = [
		async (_p, onEvent) => {
			bashTag(onEvent);
			onEvent({ type: "tool", id: "t2", name: "Bash", summary: "git push origin refs/tags/v1.0.0", status: "failed", output: "Permission for this action has been denied" });
			onEvent({ type: "text", text: final });
			return { text: final, stopReason: "end_turn" };
		},
	];
	await session.chat("builder", "/tag push");
	await Bun.sleep(5);
	await expectCleanEnd(session, builder, events);
});

test("a push the user denies through the permission request ends the turn normally, with no retry turn", async () => {
	const { session, builder, events } = setup();
	builder.replies = [
		async (_p, onEvent) => {
			bashTag(onEvent);
			const allowed = await builder.opts!.askPermission!({ tool: "Bash", summary: "git push origin refs/tags/v1.0.0" });
			expect(allowed).toBe(false);
			onEvent({ type: "tool", id: "t2", name: "Bash", summary: "git push origin refs/tags/v1.0.0", status: "failed", output: "The user denied this action" });
			onEvent({ type: "text", text: final });
			return { text: final, stopReason: "end_turn" };
		},
	];
	const turn = session.chat("builder", "/tag push");
	const req = events.find((e) => e.type === "permission") as { id: string; summary: string } | undefined;
	expect(req).toMatchObject({ role: "builder", tool: "Bash", summary: "git push origin refs/tags/v1.0.0" });
	session.answerPermission(req!.id, false);
	await turn;
	await Bun.sleep(5);
	expect(events.filter((e) => e.type === "permission-resolved")).toMatchObject([{ allow: false }]);
	await expectCleanEnd(session, builder, events);
});

test("/tag is refused in the read-only simplifier's pane", async () => {
	const { session, builder, simplifier, events } = setup();
	await expect(session.chat("simplifier", "/tag push v3.0.0")).rejects.toThrow("/tag works in the builder's composer only");
	expect(simplifier.prompts).toEqual([]);
	expect(builder.prompts).toEqual([]);
	expect(events.filter((e) => e.type === "user" || e.type === "turn-start")).toEqual([]);
});

test("any whitespace may separate /tag's arguments", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "/tag\npush");
	await session.chat("builder", "/tag\tv1.0.0");
	await session.startLoop("/tag\npush v2.0.0");
	expect(builder.prompts).toEqual([tagPrompt(true), tagPrompt(false, "v1.0.0"), tagPrompt(true, "v2.0.0")]);
	expect(session.snapshot()).toMatchObject({ loop: false, busy: false });
});

test("/tag with a loop configured is a chat turn: no loop, no finish turn", async () => {
	const { session, builder, simplifier, events } = setup();
	await session.startLoop("/tag v1.0.0");
	expect(builder.prompts).toEqual([tagPrompt(false, "v1.0.0")]);
	expect(simplifier.prompts).toEqual([]);
	expect(events.some((e) => e.type === "phase" || e.type === "loop-end")).toBe(false);
	expect(userTexts(events)).toEqual(["/tag v1.0.0"]);
	expect(session.snapshot()).toMatchObject({ loop: false, busy: false });
});

test("/tag refuses attachments and malformed arguments, without starting a turn", async () => {
	const { session, builder, events } = setup();
	const png = [{ mimeType: "image/png", data: "iVBORw0KGgo=" }];
	await expect(session.chat("builder", "/tag", png)).rejects.toThrow("Send /tag without attachments.");
	await expect(session.chat("builder", "/tag", undefined, undefined, [{ name: "a.txt", mimeType: "text/plain", data: "aGk=" }])).rejects.toThrow("Send /tag without attachments.");
	for (const bad of ["/tag a b", "/tag push a b", "/tag  push v1 extra", "/tag v1;rm", "/tag push $(x)", "/tag -f"]) {
		await expect(session.chat("builder", bad)).rejects.toThrow("Usage: /tag [push] [name]");
	}
	expect(builder.prompts).toEqual([]);
	expect(events.filter((e) => e.type === "user" || e.type === "turn-start")).toEqual([]);
	expect(session.snapshot().busy).toBe(false);
});

test("/tags and /tagline are ordinary text", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "/tags");
	await session.chat("builder", "/tagline foo");
	expect(builder.prompts).toEqual(["/tags", "/tagline foo"]);
});

test("editing a message into /tag sends the tag prompt", async () => {
	const { session, builder, events } = setup();
	Object.assign(builder, { checkpoint: () => "c0", rewind: async () => {} });
	await session.chat("builder", "hello");
	const mid = (events.find((e) => e.type === "user") as { mid?: string }).mid!;
	await session.edit("builder", mid, "/tag push");
	expect(builder.prompts).toEqual(["hello", tagPrompt(true)]);
});

test("a refused /tag edit leaves the conversation as it was", async () => {
	const { session, builder, events } = setup();
	let rewinds = 0;
	Object.assign(builder, { checkpoint: () => "c0", rewind: async () => void rewinds++ });
	await session.chat("builder", "hello", [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
	await session.chat("builder", "plain");
	const [withImage, plain] = events.filter((e) => e.type === "user").map((e) => (e as { mid?: string }).mid!);
	await expect(session.edit("builder", plain!, "/tag a b")).rejects.toThrow("Usage: /tag [push] [name]");
	await expect(session.edit("builder", withImage!, "/tag")).rejects.toThrow("Send /tag without attachments.");
	expect(rewinds).toBe(0);
	expect(userTexts(session.history())).toEqual(["hello", "plain"]);
	expect(builder.prompts).toEqual(["hello", "plain"]);
});

test("a refused /tag doesn't switch the model it was resent with", async () => {
	const { session, builder, created } = setup();
	await expect(session.chat("builder", "/tag -f", undefined, { spec: "agy:gemini-x" })).rejects.toThrow("Usage: /tag [push] [name]");
	await expect(session.chat("builder", "/tag", [{ mimeType: "image/png", data: "iVBORw0KGgo=" }], { spec: "agy:gemini-x" })).rejects.toThrow("Send /tag without attachments.");
	expect(created).toHaveLength(2);
	expect(session.snapshot().roles.builder?.spec).toBe("claude:opus");
	expect(builder.prompts).toEqual([]);
});

/** A builder reply that waits until the returned release is called. */
function gated(builder: FakeBackend, ...rest: string[]) {
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	builder.replies = [async () => (await gate, { text: "built", stopReason: "end_turn" }), ...rest];
	return () => release();
}

test("/after /tag push waits for the running turn, then tags as a turn of its own", async () => {
	const { session, builder, events } = setup();
	const release = gated(builder);
	const running = session.chat("builder", "build it");
	await session.after("builder", "/tag push v1.0.0");
	expect(events.find((e) => e.type === "user" && e.source === "steer")).toMatchObject({ text: "/tag push v1.0.0", queued: true, after: true });
	expect(builder.prompts).toEqual(["build it"]);
	release();
	await running;
	expect(builder.prompts).toEqual(["build it", tagPrompt(true, "v1.0.0")]);
	expect(session.snapshot().busy).toBe(false);
});

test("/after /tag waits for the whole loop", async () => {
	const { session, builder } = setup();
	const release = gated(builder);
	const loop = session.startLoop("make it");
	await session.after("builder", "/tag push");
	release();
	await loop;
	expect(builder.prompts.at(-1)).toBe(tagPrompt(true));
	expect(builder.prompts.slice(0, -1).some((p) => p.includes("Create a new tag"))).toBe(false);
});

test("a queued /tag runs apart from the /after messages around it, in order", async () => {
	const { session, builder } = setup();
	const release = gated(builder);
	const running = session.chat("builder", "build it");
	await session.after("builder", "bump the version");
	await session.after("builder", "and commit it");
	await session.after("builder", "/tag push");
	await session.after("builder", "then update the changelog");
	release();
	await running;
	expect(builder.prompts).toEqual(["build it", "bump the version\n\nand commit it", tagPrompt(true), "then update the changelog"]);
});

test("/after /tag is refused like /tag, before anything is queued", async () => {
	const { session, builder, simplifier, events } = setup();
	const release = gated(builder);
	const running = session.chat("builder", "build it");
	await expect(session.after("builder", "/tag a b")).rejects.toThrow("Usage: /tag [push] [name]");
	await expect(session.after("builder", "/tag", [{ mimeType: "image/png", data: "iVBORw0KGgo=" }])).rejects.toThrow("Send /tag without attachments.");
	await expect(session.after("simplifier", "/tag push")).rejects.toThrow("/tag works in the builder's composer only");
	expect(events.some((e) => e.type === "user" && e.source === "steer")).toBe(false);
	release();
	await running;
	expect(builder.prompts).toEqual(["build it"]);
	expect(simplifier.prompts).toEqual([]);
});

test("/after /tag with nothing running tags at once", async () => {
	const { session, builder } = setup();
	await session.after("builder", "/tag push");
	expect(builder.prompts).toEqual([tagPrompt(true)]);
});

test("/after /tag is refused in research mode", async () => {
	const { session, builder } = setup();
	session.setResearch(true);
	await expect(session.after("builder", "/tag push")).rejects.toThrow("Research mode is on: /tag is unavailable");
	expect(builder.prompts).toEqual([]);
});

test("stopping the work cancels a queued /tag; queued messages still wait for the next prompt", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build it");
	await session.after("builder", "remember the changelog");
	await session.after("builder", "/tag push");
	const tagId = (events.filter((e) => e.type === "user" && e.source === "steer").at(-1) as { id: string }).id;
	await session.stop();
	await running;
	expect(events).toContainEqual(expect.objectContaining({ type: "steer-cancelled", role: "builder", id: tagId }));
	await session.chat("builder", "fix the failing test first");
	expect(builder.prompts).toHaveLength(2);
	expect(builder.prompts[1]).toContain("remember the changelog");
	expect(builder.prompts[1]).toContain("fix the failing test first");
	expect(builder.prompts.some((p) => p.includes("Create a new tag"))).toBe(false);
});

test("a /tag queued before a stop never reaches the builder once research mode is on", async () => {
	const { session, builder } = setup();
	builder.replies = ["hang"];
	const running = session.chat("builder", "build it");
	await session.after("builder", "/tag push");
	await session.stop();
	await running;
	session.setResearch(true);
	await session.chat("builder", "how does it work?");
	expect(builder.prompts.some((p) => p.includes("Create a new tag"))).toBe(false);
});
