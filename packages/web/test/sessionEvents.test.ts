import { expect, test } from "bun:test";

test("the page reports live session events once rendered, and none of a replayed history", () => {
	const proc = Bun.spawnSync(["bun", new URL("./fixtures/session-events.ts", import.meta.url).pathname], { stderr: "pipe", stdout: "pipe" });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	const r = JSON.parse(proc.stdout.toString());
	expect(r.replayed).toEqual({ seen: 0, messages: 1 });
	expect(r.live).toEqual([
		{ type: "turn-start", turn: 2, messages: 1 },
		{ type: "agent", turn: 2, messages: 2 },
		{ type: "turn-end", turn: 2, messages: 2 },
	]);
	expect(r.after).toEqual(["turn-start"]);
});
