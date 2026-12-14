import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { ImageStore } from "../src/image-store.ts";
import { FakeBackend } from "./fake-backend.ts";

/** A real 1x1 PNG, so the image store can save it. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** A fake whose conversation is its list of prompts; a checkpoint is how many there were. */
class RewindBackend extends FakeBackend {
	rewinds: string[] = [];
	checkpoint() {
		return String(this.prompts.length);
	}
	async rewind(cp: string) {
		this.rewinds.push(cp);
		this.prompts.splice(Number(cp));
	}
}

// Loop messages with files save them under the session's cwd.
const cwd = mkdtempSync(join(tmpdir(), "ouroboros-edit-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

/** rewindingSimplifier: the simplifier can rewind too (as a Claude one can). */
/** extra: more session options (a title generator, a saved transcript to restore, a history limit). */
function setup(rewindingSimplifier = false, extra: Partial<SessionOptions> = {}) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = o.role === "builder" || rewindingSimplifier ? new RewindBackend(kind, o.role, o.model) : new FakeBackend(kind, o.role, o.model);
			created.push(b);
			return b;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		...extra,
	});
	const live: SessionEvent[] = [];
	session.subscribe((e) => live.push(e));
	return { session, builder: created[0] as RewindBackend, simplifier: created[1] as RewindBackend, live };
}

const users = (log: SessionEvent[]) => log.flatMap((e) => (e.type === "user" ? [`${e.role}:${e.text}`] : []));

test("editing a chat message rewinds the agent and the role's transcript, then sends the new text", async () => {
	const { session, builder, live } = setup();
	await session.chat("builder", "one");
	await session.chat("simplifier", "side");
	await session.chat("builder", "two");
	await session.chat("builder", "three");
	const two = session.history().find((e) => e.type === "user" && e.text === "two");
	if (two?.type !== "user" || two.source !== "chat" || !two.mid) throw new Error("two is not editable");

	await session.edit("builder", two.mid, "TWO");

	expect(builder.rewinds).toEqual(["1"]);
	expect(builder.prompts).toEqual(["one", "TWO"]);
	expect(users(session.history())).toEqual(["builder:one", "simplifier:side", "builder:TWO"]);
	// Turns of the dropped messages are gone; the other pane keeps its own.
	expect(session.history().filter((e) => e.type === "turn-start").map((e) => (e as { role: string }).role)).toEqual(["builder", "simplifier", "builder"]);
	expect(live.some((e) => e.type === "rewound" && e.mid === two.mid)).toBe(true);
	expect(session.history().some((e) => e.type === "rewound")).toBe(false);
});

test("an edit can switch the role's model and effort once rewound, before sending the new text", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "one");
	const one = session.history().find((e) => e.type === "user" && e.text === "one") as { mid: string };

	await session.edit("builder", one.mid, "ONE", undefined, { spec: "claude:sonnet", effort: "low" });

	expect(builder.rewinds).toEqual(["0"]);
	expect(builder.getModel()).toBe("sonnet");
	expect(builder.getEffort()).toBe("low");
	expect(builder.prompts).toEqual(["ONE"]);
	expect(users(session.history())).toEqual(["builder:ONE"]);
});

test("an edit with an unknown spec or effort is refused before anything is rewound", async () => {
	const { session, builder } = setup(false, {
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			if (kind !== "claude" && kind !== "agy") throw new Error(`Unknown backend "${kind}".`);
			return { kind, model };
		},
	});
	await session.chat("builder", "one");
	const one = session.history().find((e) => e.type === "user" && e.text === "one") as { mid: string };

	await expect(session.edit("builder", one.mid, "ONE", undefined, { spec: "foo:bar" })).rejects.toThrow("Unknown backend");
	await expect(session.edit("builder", one.mid, "ONE", undefined, { effort: "huge" as never })).rejects.toThrow("Unknown effort");

	expect(builder.rewinds).toEqual([]);
	expect(users(session.history())).toEqual(["builder:one"]);
});

test("editing is refused while the role works, and for messages without a checkpoint", async () => {
	const { session, builder, simplifier } = setup();
	await session.chat("simplifier", "s");
	const s = session.history().find((e) => e.type === "user");
	expect(s?.type === "user" && s.source === "chat" && s.mid).toBeFalsy();
	builder.replies.push("hang");
	void session.chat("builder", "a");
	const a = session.history().find((e) => e.type === "user" && e.text === "a") as { mid: string };
	await expect(session.edit("builder", a.mid, "b")).rejects.toThrow("busy");
	await session.stop();
	await expect(session.edit("builder", "m999", "b")).rejects.toThrow("can no longer be edited");
	expect(simplifier.prompts).toEqual(["s"]);
});

const TXT = { name: "notes.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") };
const IMG = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
const loopMsg = (log: SessionEvent[], text: string) => {
	const e = log.find((x) => x.type === "user" && x.source === "chat" && x.text === text);
	if (e?.type !== "user" || e.source !== "chat") throw new Error(`no message ${text}`);
	return e;
};

test("the message that starts a loop is editable and marked as a loop", async () => {
	const { session } = setup();
	await session.startLoop("make it");
	expect(loopMsg(session.history(), "make it")).toMatchObject({ mid: expect.any(String), checkpoint: "0", loop: true });
	await session.chat("builder", "plain");
	expect(loopMsg(session.history(), "plain")).not.toHaveProperty("loop");
});

test("editing a loop message rewinds the builder and reruns the loop with the new text", async () => {
	const { session, builder, live } = setup();
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	const phasesBefore = session.history().filter((e) => e.type === "phase").length;
	expect(phasesBefore).toBeGreaterThan(0);
	const promptsBefore = builder.prompts.length;
	expect(promptsBefore).toBeGreaterThan(0);

	await session.edit("builder", old.mid!, "make it better");

	expect(builder.rewinds).toEqual(["0"]);
	expect(live.some((e) => e.type === "rewound" && e.mid === old.mid)).toBe(true);
	const log = session.history();
	expect(users(log)).toEqual(["builder:make it better"]);
	const neu = loopMsg(log, "make it better");
	expect(neu).toMatchObject({ loop: true, checkpoint: "0" });
	expect(neu.mid).not.toBe(old.mid);
	// A loop ran again (phases and the build prompt), not a plain chat turn.
	expect(log.filter((e) => e.type === "phase").length).toBe(phasesBefore);
	expect(log.some((e) => e.type === "loop-end")).toBe(true);
	expect(builder.prompts.length).toBe(promptsBefore);
	expect(builder.prompts[0]).toContain("make it better");
	expect(builder.prompts[0]).not.toContain("make it\n");
});

test("editing a loop message keeps its images and files", async () => {
	const { session, builder } = setup();
	await session.startLoop("fix it", [IMG], [TXT]);
	const old = loopMsg(session.history(), "fix it");
	expect(old.files).toHaveLength(1);
	await session.edit("builder", old.mid!, "fix it well");
	const neu = loopMsg(session.history(), "fix it well");
	expect(neu).toMatchObject({ loop: true, images: [IMG], files: old.files });
	expect(builder.prompts[0]).toContain("fix it well\n\n[The user attached a file");
	expect(builder.sentImages[0]).toEqual([IMG]);
});

test("editing a loop message into a /tag command goes through chat", async () => {
	const { session } = setup();
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	await session.edit("builder", old.mid!, "/tag v1");
	const neu = loopMsg(session.history(), "/tag v1");
	expect(neu).not.toHaveProperty("loop");
});

test("editing a message into /clear resets without rewinding; with attachments a loop message reruns the loop", async () => {
	const { session, builder } = setup();
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	await session.edit("builder", old.mid!, "/clear");
	expect(builder.rewinds).toEqual([]);
	expect(builder.resets).toBe(1);
	expect(users(session.history())).toEqual([]);

	await session.startLoop("fix it", [IMG]);
	const withImage = loopMsg(session.history(), "fix it");
	await session.edit("builder", withImage.mid!, "/clear");
	expect(builder.resets).toBe(1);
	expect(loopMsg(session.history(), "/clear")).toMatchObject({ loop: true, images: [IMG] });
});

test("a /clear edit resets only that pane, even while another pane works", async () => {
	const { session, builder, simplifier } = setup();
	await session.chat("builder", "one");
	const one = loopMsg(session.history(), "one");
	simplifier.replies.push("hang");
	void session.chat("simplifier", "side");
	await session.edit("builder", one.mid!, "/clear");
	expect([builder.resets, simplifier.resets]).toEqual([1, 0]);
	expect(builder.rewinds).toEqual([]);
	expect(users(session.history())).toEqual(["simplifier:side"]);
	await session.stop();
});

test("a /clear-all edit is refused, conversation intact, while another pane works", async () => {
	const { session, builder, simplifier } = setup();
	await session.chat("builder", "one");
	const one = loopMsg(session.history(), "one");
	simplifier.replies.push("hang");
	void session.chat("simplifier", "side");
	await expect(session.edit("builder", one.mid!, "/clear-all")).rejects.toThrow("busy");
	expect(builder.rewinds).toEqual([]);
	expect(users(session.history())).toEqual(["builder:one", "simplifier:side"]);
	await session.stop();
});

test("rerunning a loop is refused while the simplifier works, even when it starts during the rewind; a /tag edit is not", async () => {
	const { session, builder, simplifier } = setup();
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	simplifier.replies.push("hang");
	void session.chat("simplifier", "side");
	await expect(session.edit("builder", old.mid!, "make it better")).rejects.toThrow("Wait for the running turn");
	expect(builder.rewinds).toEqual([]);
	await session.edit("builder", old.mid!, "/tag v1");
	expect(builder.rewinds).toEqual(["0"]);
	await session.stop();

	await session.startLoop("again");
	const again = loopMsg(session.history(), "again");
	const rewind = builder.rewind.bind(builder);
	builder.rewind = async (cp: string) => {
		await rewind(cp);
		simplifier.replies.push("hang");
		void session.chat("simplifier", "meanwhile");
	};
	await expect(session.edit("builder", again.mid!, "again, better")).rejects.toThrow("Wait for the running turn");
	expect(loopMsg(session.history(), "again").mid).toBe(again.mid);
	await session.stop();
});

test("editing a loop message checks its images before rewinding", async () => {
	const { session, builder } = setup();
	await session.startLoop("fix it", [IMG]);
	const old = loopMsg(session.history(), "fix it");
	builder.imageSupport = false;
	await expect(session.edit("builder", old.mid!, "fix it well")).rejects.toThrow("does not accept images");
	expect(builder.rewinds).toEqual([]);
	expect(loopMsg(session.history(), "fix it").mid).toBe(old.mid);
});

test("the last loop task follows edits that drop a loop message", async () => {
	const { session } = setup();
	await session.startLoop("first");
	await session.startLoop("second");
	expect(session.summary().lastTask).toBe("second");
	await session.edit("builder", loopMsg(session.history(), "second").mid!, "/tag v1");
	expect(session.summary().lastTask).toBe("first");
	await session.edit("builder", loopMsg(session.history(), "first").mid!, "/tag v2");
	expect(session.summary().lastTask).toBeUndefined();
});

const roleOf = (e: SessionEvent) => ("role" in e ? e.role : undefined);

test("editing a loop message also rewinds the simplifier and drops its part in the loop", async () => {
	const { session, builder, simplifier, live } = setup(true);
	await session.chat("simplifier", "side");
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	expect(old.checkpoints).toEqual({ simplifier: "1" });
	expect(simplifier.prompts.length).toBeGreaterThan(1);

	await session.edit("builder", old.mid!, "make it better");

	expect(builder.rewinds).toEqual(["0"]);
	expect(simplifier.rewinds).toEqual(["1"]);
	// The simplifier's earlier chat stays; its review of the old task went, and the rerun reviewed afresh.
	expect(simplifier.prompts[0]).toBe("side");
	expect(simplifier.prompts.slice(1).join("\n")).not.toContain("make it\n");
	const log = session.history();
	const at = log.indexOf(loopMsg(log, "make it better"));
	expect(log.slice(0, at).filter((e) => roleOf(e) === "simplifier" && e.type === "turn-start")).toHaveLength(1);
	// The page replays the history left after the rewind, since it can't tell where the simplifier's part began.
	const rewound = live.find((e) => e.type === "rewound");
	expect(rewound?.type === "rewound" && rewound.events?.some((e) => e.type === "user" && e.text === "make it")).toBe(false);
	expect(rewound?.type === "rewound" && rewound.events?.some((e) => e.type === "user" && e.text === "side")).toBe(true);
});

test("after /clear in the simplifier, editing an earlier loop message doesn't rewind it to its old conversation", async () => {
	const { session, builder, simplifier } = setup(true);
	await session.startLoop("make it");
	const held = loopMsg(session.history(), "make it");
	expect(held.checkpoints).toEqual({ simplifier: "0" });
	await session.chat("simplifier", "/clear");
	// Events handed out before the reset are left as they were.
	expect(held.checkpoints).toEqual({ simplifier: "0" });
	const old = loopMsg(session.history(), "make it");
	expect(old.checkpoints).toBeUndefined();
	await session.chat("simplifier", "fresh");

	await session.edit("builder", old.mid!, "make it better");

	expect(builder.rewinds).toEqual(["0"]);
	expect(simplifier.rewinds).toEqual([]);
	// The simplifier's post-/clear chat stays.
	expect(users(session.history())).toContain("simplifier:fresh");
});

test("a plain chat edit rewinds its own pane only, without a replay", async () => {
	const { session, simplifier, live } = setup(true);
	await session.chat("builder", "one");
	await session.chat("simplifier", "side");
	await session.edit("builder", loopMsg(session.history(), "one").mid!, "ONE");
	expect(simplifier.rewinds).toEqual([]);
	const rewound = live.find((e) => e.type === "rewound");
	expect(rewound?.type === "rewound" && rewound.events).toBeUndefined();
});

test("a loop message edit is refused while the simplifier works, even into /tag, when the simplifier is rewound too", async () => {
	const { session, builder, simplifier } = setup(true);
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	simplifier.replies.push("hang");
	void session.chat("simplifier", "side");
	await expect(session.edit("builder", old.mid!, "/tag v1")).rejects.toThrow("busy");
	expect(builder.rewinds).toEqual([]);
	await session.stop();
});

test("when the simplifier can't be rewound, the edit goes on and its events stay", async () => {
	const { session, simplifier, live } = setup(true);
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	const turns = session.history().filter((e) => roleOf(e) === "simplifier" && e.type === "turn-start").length;
	simplifier.rewind = async () => {
		throw new Error("not in its saved conversation");
	};
	await session.edit("builder", old.mid!, "/tag v1");
	expect(live.some((e) => e.type === "info" && e.role === "simplifier" && e.text.includes("not in its saved conversation"))).toBe(true);
	expect(session.history().filter((e) => roleOf(e) === "simplifier" && e.type === "turn-start")).toHaveLength(turns);
	const rewound = live.find((e) => e.type === "rewound");
	expect(rewound?.type === "rewound" && rewound.events).toBeUndefined();
});

test("a simplifier that ran no turn since the loop message isn't rewound, yet its later events go", async () => {
	const { session, simplifier, live } = setup(true);
	session.setRounds(0);
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	expect(old.checkpoints).toBeDefined();
	// After a restart the backend no longer knows the checkpoint; rewinding to it would fail.
	simplifier.rewind = async () => {
		throw new Error("not in its saved conversation");
	};
	await session.edit("builder", old.mid!, "/tag v1");
	expect(live.some((e) => e.type === "info" && e.role === "simplifier")).toBe(false);
	const rewound = live.find((e) => e.type === "rewound");
	expect(rewound?.type === "rewound" && rewound.events).toBeDefined();
});

test("a simplifier rewind failure is noted only once the edit goes through", async () => {
	const { session, builder, simplifier, live } = setup(true);
	await session.startLoop("make it");
	const old = loopMsg(session.history(), "make it");
	simplifier.rewind = async () => {
		builder.replies.push("hang");
		void session.chat("builder", "meanwhile");
		throw new Error("not in its saved conversation");
	};
	await expect(session.edit("builder", old.mid!, "/tag v1")).rejects.toThrow("busy");
	expect(live.some((e) => e.type === "info" && e.role === "simplifier")).toBe(false);
	await session.stop();
});

const mid = (session: Session, text: string) => {
	const e = session.history().find((x) => x.type === "user" && x.text === text);
	if (e?.type !== "user" || e.source !== "chat" || !e.mid) throw new Error(`${text} is not editable`);
	return e.mid;
};
const settle = () => new Promise((r) => setTimeout(r, 0));

test("editing the first message titles the session again from the new text", async () => {
	const asked: string[] = [];
	const { session } = setup(false, { generateTitle: async (text) => (asked.push(text), `T ${text}`) });
	await session.chat("builder", "one");
	await session.chat("builder", "two");
	await settle();
	expect(session.summary().title).toBe("T one");

	// A later message keeps the title.
	await session.edit("builder", mid(session, "two"), "TWO");
	await settle();
	expect(session.summary().title).toBe("T one");

	await session.edit("builder", mid(session, "one"), "ONE");
	await settle();
	expect(asked).toEqual(["one", "ONE"]);
	expect(session.summary().title).toBe("T ONE");
});

test("a stale title goes when the edited first message gets none", async () => {
	let fail = false;
	const { session } = setup(false, { generateTitle: async (text) => (fail ? undefined : `T ${text}`) });
	await session.chat("builder", "one");
	await settle();
	fail = true;
	await session.edit("builder", mid(session, "one"), "ONE");
	await settle();
	expect(session.summary().title).toBeUndefined();
});

test("a title still on its way for the edited first message is dropped", async () => {
	const pending: ((t: string) => void)[] = [];
	const { session } = setup(false, { generateTitle: (text) => new Promise((r) => pending.push(() => r(`T ${text}`))) });
	await session.chat("builder", "one");
	await session.edit("builder", mid(session, "one"), "ONE");
	pending[1]!("");
	await settle();
	pending[0]!("");
	await settle();
	expect(session.summary().title).toBe("T ONE");
});

const titler = (asked: string[] = []) => ({ generateTitle: async (text: string) => (asked.push(text), `T ${text}`) });

test("the title generator sees the message's images, and an image-only message is titled", async () => {
	const seen: [string, unknown][] = [];
	const { session } = setup(false, { generateTitle: async (text, _cwd, images) => (seen.push([text, images]), `T ${text}`) });
	await session.chat("builder", "", [IMG]);
	await settle();
	expect(seen).toEqual([["", [IMG]]]);
	expect(session.summary().title).toBe("T ");
	await session.edit("builder", mid(session, ""), "fix this");
	await settle();
	expect(seen.at(-1)).toEqual(["fix this", [IMG]]);
	expect(session.summary().title).toBe("T fix this");
});

test("a stale title goes when the title generator fails for the edited first message", async () => {
	let fail = false;
	const { session } = setup(false, { generateTitle: async (text) => (fail ? Promise.reject(new Error("down")) : `T ${text}`) });
	await session.chat("builder", "one");
	await settle();
	fail = true;
	await session.edit("builder", mid(session, "one"), "ONE");
	await settle();
	expect(session.summary().title).toBeUndefined();
});

test("editing the first message into /tag clears the title; the next message titles the session", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.chat("builder", "one");
	await settle();
	await session.edit("builder", mid(session, "one"), "/tag v1");
	expect(session.summary().title).toBeUndefined();
	await session.chat("builder", "next");
	await settle();
	expect(asked).toEqual(["one", "next"]);
	expect(session.summary().title).toBe("T next");
});

test("the message that titled the session is the first that is not a /tag", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.chat("builder", "/tag v1");
	await session.chat("builder", "one");
	await settle();
	expect(session.summary().title).toBe("T one");
	await session.edit("builder", mid(session, "one"), "ONE");
	await settle();
	expect(asked).toEqual(["one", "ONE"]);
	expect(session.summary().title).toBe("T ONE");
});

const fileTitler = (asked: [string, readonly string[] | undefined][]) => ({
	generateTitle: async (text: string, _cwd: string, _images?: unknown, files?: readonly string[]) => (asked.push([text, files]), `T ${text}`),
});

test("the title generator is given the names of the attached files, and a files-only message is titled", async () => {
	const asked: [string, readonly string[] | undefined][] = [];
	const { session } = setup(false, fileTitler(asked));
	await session.chat("builder", "", undefined, undefined, [TXT]);
	await settle();
	expect(asked).toEqual([["", [TXT.name]]]);
	expect(session.summary().title).toBe("T ");
	await session.edit("builder", mid(session, ""), "what is the failure here?");
	await settle();
	expect(asked.at(-1)).toEqual(["what is the failure here?", [TXT.name]]);
});

test("a loop task's attached files are named to the title generator", async () => {
	const asked: [string, readonly string[] | undefined][] = [];
	const { session } = setup(false, fileTitler(asked));
	await session.startLoop("what is the failure here?", undefined, [TXT, { ...TXT, name: "b.log" }]);
	await settle();
	expect(asked).toEqual([["what is the failure here?", [TXT.name, "b.log"]]]);
});

test("a restored session titled by a files-only message titles it again when that message is edited", async () => {
	const { session: old } = setup(false, titler());
	await old.chat("builder", "", undefined, undefined, [TXT]);
	await old.chat("builder", "later");
	await settle();
	const asked: string[] = [];
	const { session } = setup(false, { ...titler(asked), restore: { events: old.history(), title: old.summary().title } });
	// A later message is not the one that titled the session.
	await session.edit("builder", mid(session, "later"), "LATER");
	await settle();
	expect(asked).toEqual([]);
	await session.edit("builder", mid(session, ""), "what is the failure here?");
	await settle();
	expect(asked).toEqual(["what is the failure here?"]);
	expect(session.summary().title).toBe("T what is the failure here?");
});

test("editing the loop task that titled the session titles it again", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.startLoop("make it");
	await settle();
	await session.edit("builder", loopMsg(session.history(), "make it").mid!, "make it better");
	await settle();
	expect(asked).toEqual(["make it", "make it better"]);
	expect(session.summary().title).toBe("T make it better");
});

const REVIEW_TITLE = "T Review the existing changes: the auth module";

test("editing a builder message after the /review that titled the session keeps the title", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.startReview("the auth module");
	await session.chat("builder", "add a test");
	await settle();
	await session.edit("builder", mid(session, "add a test"), "add two tests");
	await settle();
	expect(asked).toEqual(["Review the existing changes: the auth module"]);
	expect(session.summary().title).toBe(REVIEW_TITLE);
	// Nor into a /tag, which would otherwise clear it.
	await session.edit("builder", mid(session, "add two tests"), "/tag v1");
	expect(session.summary().title).toBe(REVIEW_TITLE);
});

test("a /review title stays when the simplifier is cleared and a later builder message is edited", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.startReview("the auth module");
	await settle();
	await session.reset("simplifier");
	await session.chat("builder", "a");
	await session.edit("builder", mid(session, "a"), "b");
	await settle();
	expect(asked).toEqual(["Review the existing changes: the auth module"]);
	expect(session.summary().title).toBe(REVIEW_TITLE);
});

test("after /review and clearing the builder, the next builder message titles the session and its edit retitles it", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.startReview("the auth module");
	await settle();
	await session.reset("builder");
	expect(session.summary().title).toBeUndefined();
	await session.chat("builder", "a");
	await session.edit("builder", mid(session, "a"), "b");
	await settle();
	expect(asked).toEqual(["Review the existing changes: the auth module", "a", "b"]);
	expect(session.summary().title).toBe("T b");
});

test("editing an untitled builder message from before the /review that titled the session keeps the title", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.chat("builder", "secret", undefined, { hidden: true });
	await session.startReview("the auth module");
	await settle();
	await session.edit("builder", mid(session, "secret"), "secret two");
	await settle();
	expect(asked).toEqual(["Review the existing changes: the auth module"]);
	expect(session.summary().title).toBe(REVIEW_TITLE);
});

test("a restored session titled by /review keeps its title when a later builder message is edited", async () => {
	const { session: old } = setup(false, titler());
	await old.startReview("the auth module");
	await old.chat("builder", "a");
	await settle();
	const { session } = setup(false, { ...titler(), restore: { events: old.history(), title: old.summary().title } });
	await session.edit("builder", mid(session, "a"), "b");
	await settle();
	expect(session.summary().title).toBe(REVIEW_TITLE);
});

test("without a title generator, editing the first message of a restored session drops its title", async () => {
	const { session: old } = setup();
	await old.chat("builder", "one");
	const { session } = setup(false, { restore: { events: old.history(), title: "Old title" } });
	expect(session.summary().title).toBe("Old title");
	await session.edit("builder", mid(session, "one"), "ONE");
	expect(session.summary().title).toBeUndefined();
});

test("a title whose message was trimmed off the history stays when the oldest message left is edited", async () => {
	const asked: string[] = [];
	const { session } = setup(false, { ...titler(asked), historyLimit: 12 });
	await session.chat("builder", "one");
	for (const t of ["two", "three", "four", "five"]) await session.chat("builder", t);
	await settle();
	expect(users(session.history())[0]).not.toBe("builder:one");
	const first = users(session.history())[0]!.slice("builder:".length);
	await session.edit("builder", mid(session, first), "edited");
	await settle();
	expect(asked).toEqual(["one"]);
	expect(session.summary().title).toBe("T one");
});

test("a malformed /tag in a restored transcript does not break editing a later message", async () => {
	const { session: old } = setup();
	await old.chat("builder", "one");
	await old.chat("builder", "two");
	const events = old.history().map((e) => (e.type === "user" && e.text === "one" ? { ...e, text: "/tag a b" } : e));
	const asked: string[] = [];
	const { session, builder } = setup(false, { ...titler(asked), restore: { events, title: "Old title" } });
	await session.edit("builder", mid(session, "two"), "TWO");
	await settle();
	expect(builder.prompts).toEqual(["TWO"]);
	expect(asked).toEqual([]);
	expect(session.summary().title).toBe("Old title");
});

test("editing a restored message whose images were saved by ref sends them again, read back from the store", async () => {
	const { session: old } = setup();
	await old.chat("builder", "look", [{ mimeType: "image/png", data: PNG }]);
	const images = new ImageStore(join(cwd, "images"));
	const { session, builder } = setup(false, { restore: { events: old.history().map((e) => images.putEvent(e)) }, images });
	// Plain checks: toMatchObject with expect.any() would write the matcher into the logged event.
	const [img] = (session.history().find((e) => e.type === "user") as { images: { data: string; ref?: string }[] }).images;
	expect(img!.data).toBe("");
	expect(img!.ref).toMatch(/^[0-9a-f]{32}$/);
	await session.edit("builder", mid(session, "look"), "look again");
	expect(builder.prompts).toEqual(["look again"]);
	expect(builder.sentImages.at(-1)).toEqual([{ mimeType: "image/png", data: PNG }]);
});

test("editing a restored message whose saved image is gone fails before rewinding anything", async () => {
	const { session: old } = setup();
	await old.chat("builder", "look", [{ mimeType: "image/png", data: PNG }]);
	await old.chat("builder", "more");
	const events = old.history().map((e) => new ImageStore(join(cwd, "images-gone")).putEvent(e));
	rmSync(join(cwd, "images-gone"), { recursive: true, force: true });
	const { session, builder } = setup(false, { restore: { events }, images: new ImageStore(join(cwd, "images-gone")) });
	await expect(session.edit("builder", mid(session, "look"), "look again")).rejects.toThrow("no longer saved");
	expect(builder.rewinds).toEqual([]);
	expect(users(session.history())).toEqual(["builder:look", "builder:more"]);
});

test("a hidden chat message is still editable, and an edit of it stays hidden", async () => {
	const { session, builder, live } = setup();
	await session.chat("builder", "quiet", undefined, { hidden: true });
	const first = live.find((e) => e.type === "user");
	expect(first).toMatchObject({ hidden: true, mid: expect.any(String), checkpoint: "0" });
	await session.edit("builder", (first as { mid: string }).mid, "quieter");
	expect(builder.prompts).toEqual(["quieter"]);
	expect(live.filter((e) => e.type === "user").at(-1)).toMatchObject({ text: "quieter", hidden: true });
});

test("editing the first visible message after a hidden one titles the session again", async () => {
	const asked: string[] = [];
	const { session } = setup(false, titler(asked));
	await session.chat("builder", "quiet", undefined, { hidden: true });
	await session.chat("builder", "one");
	await settle();
	expect(session.summary().title).toBe("T one");
	await session.edit("builder", mid(session, "one"), "ONE");
	await settle();
	expect(asked).toEqual(["one", "ONE"]);
	expect(session.summary().title).toBe("T ONE");
});

test("editing a hidden message before the titled one clears the title and sends the history to replay", async () => {
	const { session, live } = setup(false, titler());
	await session.chat("builder", "quiet", undefined, { hidden: true });
	await session.chat("builder", "one");
	await settle();
	expect(session.summary().title).toBe("T one");
	await session.edit("builder", mid(session, "quiet"), "quieter");
	await settle();
	expect(session.summary().title).toBeUndefined();
	const rewound = live.find((e) => e.type === "rewound");
	// The page has no bubble for the hidden message to cut from, so it replays the history instead.
	expect(rewound?.type === "rewound" && rewound.events?.some((e) => e.type === "user" && e.text === "one")).toBe(false);
	expect(rewound?.type === "rewound" && rewound.events).toBeDefined();
});

test("editing the first message keeps a title set by /rename", async () => {
	let n = 0;
	const { session } = setup(false, { generateTitle: async () => `Generated ${++n}` });
	await session.chat("builder", "one");
	await Promise.resolve();
	session.rename("Mine");
	const one = session.history().find((e) => e.type === "user" && e.text === "one");
	if (one?.type !== "user" || one.source !== "chat" || !one.mid) throw new Error("one is not editable");
	await session.edit("builder", one.mid, "ONE");
	await Promise.resolve();
	await Promise.resolve();
	expect(session.title).toBe("Mine");
	expect(n).toBe(1);
});

const IMG2 = { mimeType: "image/png" as const, data: "iVBORw0KGgp=" };
const TXT2 = { name: "more.txt", mimeType: "text/plain", data: Buffer.from("world").toString("base64") };

test("an edit can drop an image of the message and resends the rest", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "look", [IMG, IMG2]);
	const old = loopMsg(session.history(), "look");
	await session.edit("builder", old.mid!, "look again", { images: [0, 7, -1] });
	expect(builder.sentImages.at(-1)).toEqual([IMG2]);
	expect(loopMsg(session.history(), "look again").images).toEqual([IMG2]);
});

test("an edit can drop a file of the message and resends the rest", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "read", undefined, undefined, [TXT, TXT2]);
	const old = loopMsg(session.history(), "read");
	expect(old.files).toHaveLength(2);
	await session.edit("builder", old.mid!, "read again", { files: [0] });
	const neu = loopMsg(session.history(), "read again");
	expect(neu.files).toEqual([old.files![1]]);
	expect(builder.prompts.at(-1)).toContain("more.txt");
	expect(builder.prompts.at(-1)).not.toContain("notes.txt");
});

test("an edit of a loop message can drop its attachments", async () => {
	const { session, builder } = setup();
	await session.startLoop("fix it", [IMG], [TXT]);
	const old = loopMsg(session.history(), "fix it");
	await session.edit("builder", old.mid!, "fix it well", { images: [0], files: [0] });
	const neu = loopMsg(session.history(), "fix it well");
	expect(neu.loop).toBe(true);
	expect(neu.images).toBeUndefined();
	expect(neu.files).toBeUndefined();
	expect(builder.sentImages.at(-1)).toBeUndefined();
	expect(builder.prompts.at(-1)).not.toContain("[The user attached a file");
});

test("an edit may have empty text while an attachment remains, but not when none does", async () => {
	const { session, builder } = setup();
	await session.chat("builder", "look", [IMG, IMG2]);
	const old = loopMsg(session.history(), "look");
	await expect(session.edit("builder", old.mid!, "  ", { images: [0, 1] })).rejects.toThrow("Empty message.");
	expect(builder.rewinds).toEqual([]);
	await expect(session.edit("builder", old.mid!, "")).resolves.toBeUndefined();
	expect(builder.sentImages.at(-1)).toEqual([IMG, IMG2]);
	const again = session.history().find((e) => e.type === "user" && e.source === "chat" && e.text === "");
	if (again?.type !== "user" || again.source !== "chat") throw new Error("no empty message");
	await session.edit("builder", again.mid!, "", { images: [1] });
	expect(builder.sentImages.at(-1)).toEqual([IMG]);
});

test("editing the first message down to its files titles the session again", async () => {
	const asked: [string, readonly string[] | undefined][] = [];
	const { session } = setup(false, fileTitler(asked));
	await session.chat("builder", "one", undefined, undefined, [TXT]);
	await settle();
	expect(session.summary().title).toBe("T one");
	await session.edit("builder", loopMsg(session.history(), "one").mid!, "");
	await settle();
	expect(asked).toEqual([["one", [TXT.name]], ["", [TXT.name]]]);
	expect(session.summary().title).toBe("T ");
});
