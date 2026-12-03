import type { SessionEvent, SessionSummary } from "@zolbooo/ouroboros-protocol";
import { sessionId, switchSession } from "./connection.ts";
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

/** Shows `title` with the conversation's title as the first body line, so it is clear which task the notification is
 *  about. `other`: a session not on show, whose title is used and which a click switches to. */
function show(title: string, detail: string, other?: SessionSummary) {
	if (!("Notification" in window) || Notification.permission !== "granted" || document.hasFocus()) return;
	const task = other ? (other.title ?? other.lastTask) : store.state?.title;
	const body = task ? `${task}\n${detail}` : detail;
	const n = new Notification(title, { body, icon: document.querySelector<HTMLLinkElement>("link[rel=icon]")?.href, tag: other ? `ouroboros-session-${other.id}` : "ouroboros-done" });
	n.onclick = () => {
		window.focus();
		n.close();
		if (other) switchSession(other.id);
	};
}

/** The previous session list, by id; undefined until the first list arrives (that one only seeds it). */
let lastSummaries: Map<string, SessionSummary> | undefined;

/** Notify about sessions not on show (the shown one notifies from its events): a plan became ready or an agent
 *  started waiting on the user. */
export function notifySessions(next: SessionSummary[]) {
	const prev = lastSummaries;
	lastSummaries = new Map(next.map((x) => [x.id, x]));
	if (!prev) return;
	const current = sessionId ?? next[0]?.id;
	for (const x of next) {
		const before = prev.get(x.id);
		if (!before || x.id === current) continue;
		if (x.waiting && x.waiting !== before.waiting) show("Needs you", x.waiting === "permission" ? "Waiting for your permission" : "Has a question for you", x);
		else if (x.planReady && !before.planReady) show("Plan ready", "Review the plan and build it when ready.", x);
	}
}

/** Planner turns (plan mode) by "role:turn": they run in the builder pane, but their end means a plan is ready, not that the task is done. */
const plannerTurns = new Set<string>();

/** Notify when work finishes while the window is unfocused: once per loop, or per standalone turn. */
export function notifyEvent(e: SessionEvent) {
	if (e.type === "turn-start" && e.agent === "planner") plannerTurns.add(`${e.role}:${e.turn}`);
	if (e.type === "turn-end") {
		const plan = plannerTurns.delete(`${e.role}:${e.turn}`);
		if (!plan && store.state?.loop) return;
		const ok = e.stopReason === "end_turn" || e.stopReason === "success";
		const what = e.stopReason === "cancelled" ? "was interrupted" : ok ? "finished" : `stopped: ${e.stopReason}`;
		if (!plan) show(`${cap(e.role)} ${what}`, "Your task is done.");
		else if (ok) show("Plan ready", "Review the plan and build it when ready.");
		else show(`Planner ${what}`, "No plan was produced.");
	} else if (e.type === "loop-end") {
		show(e.stopped === "error" ? "Task failed" : "Task done", `${e.rounds} round${e.rounds === 1 ? "" : "s"} · ${e.stopped}`);
	} else if (e.type === "permission" || e.type === "question") {
		show(`${cap(e.role)} needs you`, e.type === "permission" ? `Permission: ${e.tool}` : "Has a question for you");
	}
}
