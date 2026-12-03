import type { SessionEvent } from "@zolbooo/ouroboros-protocol";
import { cap } from "./dom.ts";
import { pref, store } from "./store.ts";

const asked = pref("ouroboros.notifyAsked", "no", ["no", "yes"] as const);

/** Whether to offer desktop notifications: supported, undecided, and not already declined in the app. */
export const shouldOfferNotify = () => "Notification" in window && Notification.permission === "default" && asked.get() === "no";

/** Answer the in-app notification question. "Yes" must run from a click: browsers only allow the prompt from a user gesture. */
export function answerNotify(yes: boolean) {
	asked.set("yes");
	if (yes && "Notification" in window && Notification.permission === "default") void Notification.requestPermission();
}

/** Shows `title` with the conversation's title as the first body line, so it is clear which task the notification is about. */
function show(title: string, detail: string) {
	if (!("Notification" in window) || Notification.permission !== "granted" || document.hasFocus()) return;
	const task = store.state?.title;
	const body = task ? `${task}\n${detail}` : detail;
	const n = new Notification(title, { body, icon: document.querySelector<HTMLLinkElement>("link[rel=icon]")?.href, tag: "ouroboros-done" });
	n.onclick = () => {
		window.focus();
		n.close();
	};
}

/** Notify when work finishes while the window is unfocused: once per loop, or per standalone turn. */
export function notifyEvent(e: SessionEvent) {
	if (e.type === "turn-end" && !store.state?.loop) {
		const what = e.stopReason === "cancelled" ? "was interrupted" : e.stopReason === "end_turn" || e.stopReason === "success" ? "finished" : `stopped: ${e.stopReason}`;
		show(`${cap(e.role)} ${what}`, "Your task is done.");
	} else if (e.type === "loop-end") {
		show(e.stopped === "error" ? "Task failed" : "Task done", `${e.rounds} round${e.rounds === 1 ? "" : "s"} · ${e.stopped}`);
	} else if (e.type === "permission" || e.type === "question") {
		show(`${cap(e.role)} needs you`, e.type === "permission" ? `Permission: ${e.tool}` : "Has a question for you");
	}
}
