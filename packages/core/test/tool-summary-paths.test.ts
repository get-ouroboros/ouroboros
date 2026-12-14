import { expect, test } from "bun:test";
import type { AgentEvent } from "@get-ouroboros/ouroboros-protocol/types";
import { result, Scripted } from "./scripted-query.ts";

const call = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });

test("file tool summaries show files inside the working directory relative to it", async () => {
	const b = new Scripted({ cwd: "/ws" }, [
		[
			{
				type: "assistant",
				parent_tool_use_id: null,
				session_id: "s",
				message: {
					id: "m1",
					model: "claude-opus-5-5",
					content: [
						call("R1", "Read", { file_path: "/ws/src/a.ts" }),
						call("R2", "Read", { file_path: "/elsewhere/b.ts" }),
						call("E1", "Edit", { file_path: "/ws/src/a.ts", old_string: "a", new_string: "b" }),
						call("M1", "MultiEdit", { file_path: "/ws/c.ts", edits: [] }),
						call("W1", "Write", { file_path: "/ws/d.ts", content: "" }),
						call("N1", "NotebookEdit", { notebook_path: "/ws/nb/e.ipynb", new_source: "" }),
						call("B1", "Bash", { command: "cat /ws/a.ts" }),
					],
				},
			},
			result,
		],
	]);
	const events: AgentEvent[] = [];
	await b.send("go", (e) => events.push(e));
	const summary = (id: string) => (events.find((e) => e.type === "tool" && e.id === id) as { summary?: string } | undefined)?.summary;
	expect(summary("R1")).toBe("src/a.ts");
	expect(summary("R2")).toBe("/elsewhere/b.ts");
	expect(summary("E1")).toBe("src/a.ts");
	expect(summary("M1")).toBe("c.ts");
	expect(summary("W1")).toBe("d.ts");
	expect(summary("N1")).toBe("nb/e.ipynb");
	expect(summary("B1")).toBe("cat /ws/a.ts");
});
