import { expect, test } from "bun:test";
import { ClaudeBackend } from "../src/backends/claude.ts";

const backend = (resumeSessionId?: string) => new ClaudeBackend({ role: "simplifier", model: "opus", cwd: "/tmp", resumeSessionId } as ConstructorParameters<typeof ClaudeBackend>[0]);

test("checkpoints taken before the next prompt share its uuid, within the same session", async () => {
	const b = backend("s1");
	const a = b.checkpoint();
	expect(b.checkpoint()).toBe(a);
	expect(JSON.parse(a)).toMatchObject({ s: "s1" });
	await b.reset();
	const c = JSON.parse(b.checkpoint());
	expect(c.s).toBeNull();
	expect(c.u).not.toBe(JSON.parse(a).u);
});

test("rewinding to a checkpoint nothing was sent after leaves the conversation as it is", async () => {
	const b = backend("s1");
	const cp = b.checkpoint();
	await b.rewind(cp);
	expect(JSON.parse(b.checkpoint())).toEqual(JSON.parse(cp));
});

test("a checkpoint taken before a reset or a rewind is not reused after it", async () => {
	const fresh = backend();
	const before = JSON.parse(fresh.checkpoint());
	expect(before.s).toBeNull();
	await fresh.reset();
	expect(JSON.parse(fresh.checkpoint()).u).not.toBe(before.u);
	// A rewind to the start of the conversation resets it.
	const b = backend("s1");
	const cp = JSON.parse(b.checkpoint());
	await b.rewind(JSON.stringify({ s: null, u: "other" }));
	expect(JSON.parse(b.checkpoint()).u).not.toBe(cp.u);
});
