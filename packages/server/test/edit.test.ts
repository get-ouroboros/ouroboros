import { expect, test } from "bun:test";
import { Session, type SessionEvent } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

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

function setup() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = o.role === "builder" ? new RewindBackend(kind, o.role, o.model) : new FakeBackend(kind, o.role, o.model);
			created.push(b);
			return b;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
	});
	const live: SessionEvent[] = [];
	session.subscribe((e) => live.push(e));
	return { session, builder: created[0] as RewindBackend, simplifier: created[1]!, live };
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
