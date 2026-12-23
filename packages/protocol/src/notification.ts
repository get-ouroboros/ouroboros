// What to tell the user about a session event while they are away: shared by the page's own notifications and the
// server's phone notifications (ntfy), so both say the same thing. A host app can reword them with a NotificationText
// (and, for sessions not on show, a WaitingText); the default wording is eventNotification and waitingNotification.

import type { SessionEvent } from "./events.ts";
import { type SessionSummary, type SessionWaiting, turnOk } from "./types.ts";

export interface EventNotification {
	title: string;
	detail: string;
	/** urgent: the agent waits on the user (a permission or a question). notify: the agent's own notify_user
	 *  notification. failed / done: work that ended, with an error or not. */
	kind: "urgent" | "notify" | "failed" | "done";
}

/** Chooses the notification for a session event: `eventNotification` is the default. Return undefined for no
 *  notification. `kind` still drives the phone notification's priority and tags. A host may wrap the default and
 *  reword only some events:
 *
 *    const text: NotificationText = (e, inLoop) =>
 *      e.type === "turn-end" && !inLoop ? { title: "Tutor replied", detail: "Your tutor is waiting for your answer.", kind: "done" } : eventNotification(e, inLoop);
 *
 *  Give the same function to the server (`notification` option of `startServer`) and to the page (`setNotificationText`
 *  from "@get-ouroboros/ouroboros-web/extend") so the phone and the page say the same thing. */
export type NotificationText = (e: SessionEvent, inLoop: boolean) => EventNotification | undefined;

/** What the page says about a session not on show that is waiting on the user. */
export interface WaitingNotification {
	title: string;
	detail: string;
}

/** Chooses the notification for a session not on show that started waiting on the user (`waitingNotification` is the
 *  default); return undefined for none. `session` is the session's summary, to word the text by its title or role. */
export type WaitingText = (w: SessionWaiting, session: SessionSummary) => WaitingNotification | undefined;

/** The default text for a session not on show that waits on the user. */
export function waitingNotification(w: SessionWaiting): WaitingNotification {
	return { title: "Needs you", detail: w.kind === "permission" ? w.detail : "Has a question for you" };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The notification for `e`, or undefined for events not worth one. `inLoop`: a loop is running, whose turns end
 *  without a notification (the loop's end has its own). */
export function eventNotification(e: SessionEvent, inLoop: boolean): EventNotification | undefined {
	if (e.type === "turn-end") {
		if (inLoop) return undefined;
		const what = e.stopReason === "cancelled" ? "was interrupted" : turnOk(e.stopReason) ? "finished" : `stopped: ${e.stopReason}`;
		return { title: `${cap(e.role)} ${what}`, detail: "Your task is done.", kind: turnOk(e.stopReason) ? "done" : "failed" };
	}
	if (e.type === "loop-end") {
		const passes = e.passes ? `${e.passes} pass${e.passes === 1 ? "" : "es"} · ` : "";
		return { title: e.stopped === "error" ? "Task failed" : "Task done", detail: `${passes}${e.rounds} round${e.rounds === 1 ? "" : "s"} · ${e.stopped}`, kind: e.stopped === "error" ? "failed" : "done" };
	}
	if (e.type === "agent" && e.event.type === "notify") return { title: e.event.title ?? `${cap(e.role)} notification`, detail: e.event.message, kind: "notify" };
	if (e.type === "permission") return { title: `${cap(e.role)} needs you`, detail: permissionDetail(e.tool, e.summary), kind: "urgent" };
	if (e.type === "question") return { title: `${cap(e.role)} needs you`, detail: "Has a question for you", kind: "urgent" };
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
