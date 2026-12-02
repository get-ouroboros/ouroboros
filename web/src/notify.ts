import type { SessionEvent } from "../../src/session.ts";
import { cap } from "./dom.ts";
import { store } from "./store.ts";

/** Ask for notification permission; browsers only allow this from a user gesture, so call it from one. */
export function requestNotifyPermission() {
	if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
}

function show(title: string, body: string) {
	if (!("Notification" in window) || Notification.permission !== "granted" || document.hasFocus()) return;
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
