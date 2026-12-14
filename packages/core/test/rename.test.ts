import { expect, test } from "bun:test";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { Session, type SessionOptions } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";

const parseSpec = (spec: string) => {
	const [kind, model] = spec.split(":") as [BackendKind, string];
	return { kind, model };
};

function setup(extra: Partial<SessionOptions> = {}) {
	const session = new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec,
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		...extra,
	});
	return session;
}

test("rename sets a one-line, capped title shown in the snapshot and summary", () => {
	const session = setup();
	let states = 0;
	session.subscribe((e) => e.type === "state" && states++);
	session.rename("  my\n  chat  ");
	expect(session.snapshot().title).toBe("my chat");
	expect(session.summary().title).toBe("my chat");
	expect(states).toBe(1);
	session.rename("my chat");
	expect(states).toBe(1);
	session.rename("x".repeat(500));
	expect(session.title?.length).toBe(200);
});

test("a title generated after a rename does not replace it", async () => {
	let resolve!: (t: string) => void;
	const session = setup({ generateTitle: () => new Promise<string>((r) => (resolve = r)) });
	await session.chat("builder", "hello");
	session.rename("Mine");
	resolve("Generated");
	await Promise.resolve();
	await Promise.resolve();
	expect(session.title).toBe("Mine");
});

test("resetting the primary clears a generated title but keeps a manual one, also over later tasks", async () => {
	const session = setup({ generateTitle: async (t) => `T ${t}` });
	await session.chat("builder", "hello");
	await Promise.resolve();
	await Promise.resolve();
	expect(session.title).toBe("T hello");
	await session.reset("builder");
	expect(session.title).toBeUndefined();
	session.rename("Mine");
	await session.reset("builder");
	expect(session.title).toBe("Mine");
	expect(session.transcript().titleManual).toBe(true);
	await session.chat("builder", "again");
	await Promise.resolve();
	await Promise.resolve();
	expect(session.title).toBe("Mine");
});

test("pinning the generated title by renaming to it emits state, so the manual flag gets saved", async () => {
	const session = setup({ generateTitle: async () => "Fix login" });
	await session.chat("builder", "hello");
	await Promise.resolve();
	await Promise.resolve();
	let states = 0;
	session.subscribe((e) => e.type === "state" && states++);
	session.rename("Fix login");
	expect(states).toBe(1);
	expect(session.transcript()).toMatchObject({ title: "Fix login", titleManual: true });
});

test("an empty rename clears the title and lets the next task be titled", async () => {
	const session = setup({ generateTitle: async (t) => `T ${t}` });
	session.rename("Mine");
	session.rename("  ");
	expect(session.title).toBeUndefined();
	expect(session.transcript().titleManual).toBeUndefined();
	await session.chat("builder", "next");
	await Promise.resolve();
	await Promise.resolve();
	expect(session.title).toBe("T next");
});

test("the manual flag survives restore and forks", async () => {
	const session = setup({ restore: { events: [], title: "Mine", titleManual: true } });
	expect(session.transcript().titleManual).toBe(true);
	expect((await session.forkSource()).restore.titleManual).toBe(true);
	const gen = setup({ restore: { events: [], title: "Gen" } });
	expect(gen.transcript().titleManual).toBeUndefined();
	expect((await gen.forkSource()).restore.titleManual).toBeUndefined();
});
