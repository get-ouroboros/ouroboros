// What to tell the user about a session event while they are away: shared by the page's own notifications and the
// server's Web Push, so both say the same thing.

import type { SessionEvent } from "./events.ts";

export interface EventNotification {
	title: string;
	detail: string;
	/** The agent waits on the user (a permission or a question), as opposed to work that ended. */
	urgent: boolean;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The notification for `e`, or undefined for events not worth one. `inLoop`: a loop is running, whose turns end
 *  without a notification (the loop's end has its own). */
export function eventNotification(e: SessionEvent, inLoop: boolean): EventNotification | undefined {
	if (e.type === "turn-end") {
		if (inLoop) return undefined;
		const ok = e.stopReason === "end_turn" || e.stopReason === "success";
		const what = e.stopReason === "cancelled" ? "was interrupted" : ok ? "finished" : `stopped: ${e.stopReason}`;
		return { title: `${cap(e.role)} ${what}`, detail: "Your task is done.", urgent: false };
	}
	if (e.type === "loop-end") {
		return { title: e.stopped === "error" ? "Task failed" : "Task done", detail: `${e.rounds} round${e.rounds === 1 ? "" : "s"} · ${e.stopped}`, urgent: false };
	}
	if (e.type === "permission") return { title: `${cap(e.role)} needs you`, detail: permissionDetail(e.tool, e.summary), urgent: true };
	if (e.type === "question") return { title: `${cap(e.role)} needs you`, detail: "Has a question for you", urgent: true };
	return undefined;
}

/** A permission prompt's notification line: what the tool would do, not just which tool ("manage_task" alone doesn't
 *  tell why it asks). The summary is left out when it only repeats the tool's name. */
export function permissionDetail(tool: string, summary: string | undefined): string {
	const what = notificationTask(summary);
	return what && what.toLowerCase() !== tool.toLowerCase() ? `Permission: ${tool} · ${what}` : `Permission: ${tool}`;
}

/** The first non-empty line of a conversation's title or task, at most `max` characters: a notification's first line
 *  (a task can be a whole pasted document). */
export function notificationTask(task: string | undefined, max = 120): string | undefined {
	const line = task
		?.split("\n")
		.map((l) => l.trim())
		.find(Boolean);
	if (!line) return undefined;
	const chars = [...line];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : line;
}
