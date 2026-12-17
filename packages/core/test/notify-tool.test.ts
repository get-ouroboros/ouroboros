import { expect, test } from "bun:test";
import { notifyHook, notifyTool, type UserNotification } from "../src/backends/notify-tool.ts";

type Handler = (a: unknown, e: unknown) => Promise<{ isError?: boolean }>;
const handlerOf = (onNotify: (n: UserNotification) => void) => (notifyTool(onNotify) as unknown as { handler: Handler }).handler;

test("the handler trims, omits a blank title and refuses an empty message", async () => {
	const got: UserNotification[] = [];
	const h = handlerOf((n) => got.push(n));
	expect((await h({ message: " Build done \n", title: " Done " }, {})).isError).toBeUndefined();
	await h({ message: "again", title: "  " }, {});
	expect(got).toEqual([{ message: "Build done", title: "Done" }, { message: "again" }]);
	expect((await h({ message: " \n" }, {})).isError).toBe(true);
	expect(got).toHaveLength(2);
});

const runHook = (h: object) => notifyHook(h as never, undefined, { signal: new AbortController().signal }) as Promise<{ hookSpecificOutput: { permissionDecision: string } }>;

test("the hook denies subagents and allows the main agent", async () => {
	expect((await runHook({})).hookSpecificOutput.permissionDecision).toBe("allow");
	expect((await runHook({ agent_id: "a1" })).hookSpecificOutput.permissionDecision).toBe("deny");
});
