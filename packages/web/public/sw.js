// Service worker: focuses/opens the page when a notification (shown by the page) is clicked. No caching, no fetch handler.

self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const key = (/** @type {URL} */ u) => `${u.searchParams.get("token")}|${u.searchParams.get("session")}`;
const openTarget = (/** @type {URL} */ target) => self.clients.openWindow(target.href).catch(() => {});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const target = new URL(event.notification.data?.url || "/", self.location.origin);
	event.waitUntil(
		(async () => {
			const wins = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((w) => {
				try {
					return new URL(w.url).origin === target.origin;
				} catch {
					return false;
				}
			});
			const same = wins.find((w) => key(new URL(w.url)) === key(target));
			const win = same ?? wins[0];
			if (!win) return void (await openTarget(target));
			try {
				await win.focus();
				if (same) return;
				if (await win.navigate(target.href)) return;
			} catch {}
			await openTarget(target);
		})(),
	);
});
