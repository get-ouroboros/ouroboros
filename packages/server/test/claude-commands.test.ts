import { expect, test } from "bun:test";
import { ClaudeBackend } from "../src/backends/claude.ts";

/** A backend whose idle query is a stub: supportedCommands() runs `commands`, close() is counted. */
class Stubbed extends ClaudeBackend {
	closed = 0;
	constructor(private commands: () => Promise<unknown[]>) {
		super({ role: "builder", cwd: import.meta.dir, model: "default", readOnly: false });
	}
	protected override idleQuery() {
		const stub = { supportedCommands: () => this.commands(), close: () => this.closed++ };
		return stub as unknown as ReturnType<ClaudeBackend["idleQuery"]>;
	}
}

test("listCommands drops built-in commands and an empty argument hint", async () => {
	const b = new Stubbed(async () => [
		{ name: "compact", description: "Compact", argumentHint: "", builtin: true },
		{ name: "simplify", description: "Review code", argumentHint: "" },
		{ name: "review", description: "Review a PR", argumentHint: "<pr>", aliases: ["rv"] },
	]);
	expect(await b.listCommands()).toEqual([
		{ name: "simplify", description: "Review code" },
		{ name: "review", description: "Review a PR", argumentHint: "<pr>" },
	]);
	expect(b.closed).toBe(1);
});

test("listCommands rejects when the listing fails, and still closes the query", async () => {
	const b = new Stubbed(() => Promise.reject(new Error("no init")));
	await expect(b.listCommands()).rejects.toThrow("no init");
	expect(b.closed).toBe(1);
});
