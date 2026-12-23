import { expect, test } from "bun:test";
import { eventNotification, waitingNotification } from "../src/notification.ts";

const perm = (tool: string, summary: string) => eventNotification({ type: "permission", id: "p1", role: "builder", tool, summary }, false);

test("a permission notification says what the tool would do", () => {
	expect(perm("manage_task", "Stop npm run dev")).toEqual({ title: "Builder needs you", detail: "Permission: manage_task · Stop npm run dev", kind: "urgent" });
	expect(perm("Bash", "git commit -m x\n-m y")?.detail).toBe("Permission: Bash · git commit -m x");
});

test("a permission notification without a useful summary names just the tool", () => {
	expect(perm("Bash", "")?.detail).toBe("Permission: Bash");
	expect(perm("manage_task", "manage_task")?.detail).toBe("Permission: manage_task");
	expect(perm("Edit", "edit")?.detail).toBe("Permission: Edit");
});

test("a question notification is unchanged", () => {
	expect(eventNotification({ type: "question", id: "q1", role: "builder", questions: [] }, false)).toEqual({ title: "Builder needs you", detail: "Has a question for you", kind: "urgent" });
});

const notify = (event: { type: "notify"; message: string; title?: string }) => eventNotification({ type: "agent", role: "builder", turn: 1, event }, false);

test("a notify event notifies with its title and message", () => {
	expect(notify({ type: "notify", message: "Need your input on X", title: "Blocked" })).toEqual({ title: "Blocked", detail: "Need your input on X", kind: "notify" });
	expect(notify({ type: "notify", message: "Done" })).toEqual({ title: "Builder notification", detail: "Done", kind: "notify" });
});

test("waitingNotification words a session not on show that waits on the user", () => {
	expect(waitingNotification({ kind: "question" })).toEqual({ title: "Needs you", detail: "Has a question for you" });
	expect(waitingNotification({ kind: "permission", detail: "Permission: Bash" })).toEqual({ title: "Needs you", detail: "Permission: Bash" });
});

const loopDetail = (rounds: number, passes?: number) => eventNotification({ type: "loop-end", rounds, stopped: "max-rounds", ...(passes && { passes }) }, false)?.detail;

test("a finished loop's notification counts its rounds, and its passes when it repeated", () => {
	expect(loopDetail(1)).toBe("1 round · max-rounds");
	expect(loopDetail(7, 3)).toBe("3 passes · 7 rounds · max-rounds");
	expect(loopDetail(2, 1)).toBe("1 pass · 2 rounds · max-rounds");
});
