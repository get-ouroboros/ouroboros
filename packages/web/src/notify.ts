import { isOnline, pref, send, sessionId, store, switchSession } from "@get-ouroboros/ouroboros-client";
import { eventNotification, type NotificationText, notificationTask, type SessionEvent, type SessionSummary, type WaitingText, waitingNotification } from "@get-ouroboros/ouroboros-protocol";

let notificationText: NotificationText = eventNotification;
let waitingText: WaitingText = waitingNotification;

/** The wording of notifications for the shown session's events; undefined restores the default (`eventNotification`). */
export function setNotificationText(fn?: NotificationText) {
	notificationText = fn ?? eventNotification;
}

/** The wording of notifications for sessions not on show; undefined restores the default (`waitingNotification`). */
export function setWaitingText(fn?: WaitingText) {
	waitingText = fn ?? waitingNotification;
}

const asked = pref("ouroboros.notifyAsked", "no", ["no", "yes"] as const);

/** Whether to offer desktop notifications: supported, undecided, and not already declined in the app. */
export const shouldOfferNotify = () => "Notification" in window && Notification.permission === "default" && asked.get() === "no";

/** The service worker registration, once ready (https only). */
let registration: ServiceWorkerRegistration | undefined;

/** Answer the in-app notification question. "Yes" must run from a click: browsers only allow the prompt from a user gesture. */
export function answerNotify(yes: boolean) {
	asked.set("yes");
	if (yes && "Notification" in window && Notification.permission === "default") {
		void Notification.requestPermission().catch(() => {});
	}
}

let sentActive: boolean | undefined;
/** Tell the server whether this page is visible and focused (the server skips phone notifications while one is). `force`: a new connection. */
export function notifyActive(force = false) {
	if (!isOnline()) return;
	const active = document.visibilityState === "visible" && document.hasFocus();
	if (!force && active === sentActive) return;
	if (send({ type: "active", active })) sentActive = active;
}

/** Register the service worker (remote https origin only) and watch for the page becoming (in)active. */
export function initNotify() {
	try {
		if (location.protocol === "https:" && "serviceWorker" in navigator) {
			navigator.serviceWorker
				.register("/sw.js", { scope: "/" })
				.then(() => navigator.serviceWorker.ready)
				.then((r) => (registration = r))
				.catch(() => {});
		}
		document.addEventListener("visibilitychange", () => notifyActive());
		window.addEventListener("focus", () => notifyActive());
		window.addEventListener("blur", () => notifyActive());
	} catch {
		// Never block startup.
	}
}

/** Shows `title` with the conversation's title as the first body line, so it is clear which task the notification is
 *  about. `other`: a session not on show, whose title is used and which a click switches to. */
function show(title: string, detail: string, other?: SessionSummary) {
	try {
		if (!("Notification" in window) || Notification.permission !== "granted" || document.hasFocus()) return;
		const task = notificationTask(other ? (other.title ?? other.lastTask) : store.state?.title);
		const body = task ? `${task}\n${detail}` : detail;
		const tag = other ? `ouroboros-session-${other.id}` : "ouroboros-done";
		const icon = document.querySelector<HTMLLinkElement>("link[rel=icon]")?.href;
		if (registration) {
			const url = new URL(location.href);
			if (other) url.searchParams.set("session", other.id);
			// Open the session, not the settings page this tab may be on.
			url.searchParams.delete("view");
			void registration.showNotification(title, { body, icon, tag, data: { url: url.href } }).catch(() => {});
			return;
		}
		const n = new Notification(title, { body, icon, tag });
		n.onclick = () => {
			window.focus();
			n.close();
			if (other) switchSession(other.id);
		};
	} catch {
		// A notification bug must never stop events from rendering.
	}
}

/** The previous session list, by id; undefined until the first list arrives (that one only seeds it). */
let lastSummaries: Map<string, SessionSummary> | undefined;

/** What a session not on show says about waiting on the user; undefined when it isn't waiting or says nothing. */
function waitingSays(x: SessionSummary): { title: string; detail: string } | undefined {
	if (!x.waiting) return undefined;
	try {
		return waitingText(x.waiting, x);
	} catch (err) {
		console.error("waiting text failed", err);
		return undefined;
	}
}

/** Notify about sessions not on show (the shown one notifies from its events): an agent started waiting on the
 *  user. */
export function notifySessions(next: SessionSummary[]) {
	const prev = lastSummaries;
	lastSummaries = new Map(next.map((x) => [x.id, x]));
	if (!prev) return;
	const current = sessionId ?? next[0]?.id;
	for (const x of next) {
		const before = prev.get(x.id);
		if (!before || x.id === current) continue;
		// By what it says: the list is rebroadcast for unrelated changes, and a newer permission prompt says something else.
		const text = waitingSays(x);
		if (!text) continue;
		const was = waitingSays(before);
		if (text.title !== was?.title || text.detail !== was.detail) show(text.title, text.detail, x);
	}
}

/** Notify when work finishes while the window is unfocused: once per loop, or per standalone turn. */
export function notifyEvent(e: SessionEvent) {
	let n;
	try {
		n = notificationText(e, !!store.state?.loop);
	} catch (err) {
		console.error("notification text failed", err);
		return;
	}
	if (n) show(n.title, n.detail);
}
