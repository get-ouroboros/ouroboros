// "Updates" section of the Settings page: the version, the last check and, when a newer one exists, a button that
// has the server download it and restart. Hidden until the server sends its first { type: "update" } message.

import { appName, installText, isOnline, request, send, statusText, store } from "@get-ouroboros/ouroboros-client";
import type { UpdateMessage, UpdateStatus } from "@get-ouroboros/ouroboros-protocol";
import { confirmDialog } from "./confirm.ts";
import { el, ui } from "./dom.ts";
import s from "./update.module.css";

const section = el("section", s.section);
section.hidden = true;
section.setAttribute("aria-label", "Updates");
let latest: UpdateStatus | undefined;

const name = el("span", s.name);
const check = el("button", ui.ghost, "Check now");
check.type = "button";
check.addEventListener("click", () => send({ type: "checkUpdate" }));
const head = el("div", s.head);
head.append(name, check);
const status = el("p", s.status);
status.setAttribute("role", "status");
status.setAttribute("aria-live", "polite");
const bar = el("progress", s.bar);
bar.hidden = true;
const link = el("a", s.link, "Release notes");
link.target = "_blank";
link.rel = "noopener noreferrer";
const go = el("button", ui.primary, "Update and restart");
go.type = "button";
go.addEventListener("click", () => latest && void install(latest));
const row = el("div", s.row);
row.append(link, go);
const hint = el("p", s.hint);
const readyText = el("span", s.ready);
const restart = el("button", ui.primary, "Restart");
restart.type = "button";
restart.addEventListener("click", () => void restartNow());
const ready = el("div", s.row);
ready.append(readyText, restart);
/** The Restart button's request: none yet (or reset by a new download), waiting for the server, or refused. */
let restartState: { status: "idle" } | { status: "restarting" } | { status: "failed"; error: string } = { status: "idle" };
section.append(head, status, bar, ready, row, hint);

/** The section's element, for the Settings dialog to place. */
export const updateSection = () => section;

/** The confirm dialogs' note about working sessions, or "". */
function busyWarning() {
	const busy = store.busySessions;
	return busy ? ` ${busy} session${busy === 1 ? " is" : "s are"} working; their agents will be stopped.` : "";
}

async function install(u: UpdateStatus) {
	const a = u.available;
	if (!a) return;
	const ok = await confirmDialog({
		title: `Update to v${a.version}?`,
		body: `${appName()} will download the update and restart. Open pages reconnect automatically.${busyWarning()}`,
		confirmLabel: "Update and restart",
	});
	if (ok) send({ type: "installUpdate" });
}

/** Restarts the server into the downloaded version; the socket then reconnects and the page reloads. */
async function restartNow() {
	const v = latest?.downloaded;
	const ok = await confirmDialog({
		title: v ? `Restart into v${v}?` : "Restart the server?",
		body: `${appName()} will restart, resuming every chat. Open pages reconnect automatically.${busyWarning()}`,
		confirmLabel: "Restart",
	});
	if (!ok) return;
	// Offline, the request would never be sent and would wait out its whole timeout.
	if (!isOnline()) restartState = { status: "failed", error: "Not connected." };
	else {
		restartState = { status: "restarting" };
		refreshUpdate();
		let error: string | undefined;
		try {
			error = (await request<{ type: "restarted"; error?: string }>({ type: "restart" }, { timeoutMs: 300_000 })).error;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		// On success the server goes away and the page reloads; until then the button stays on "Restarting…".
		if (error) restartState = { status: "failed", error };
	}
	refreshUpdate();
}

/** Re-renders from the last status (the "checked 5 minutes ago" text ages while the dialog is closed). */
export function refreshUpdate() {
	if (latest) renderUpdate({ type: "update", status: latest });
}

/** Updates the section's nodes in place, so focus, the live region and the progress transition survive. */
export function renderUpdate(m: UpdateMessage) {
	const u = m.status;
	// A new download (or one starting) makes an earlier refusal stale.
	if (restartState.status === "failed" && (u.installing || u.downloaded !== latest?.downloaded)) restartState = { status: "idle" };
	latest = u;
	section.hidden = false;
	const restarting = restartState.status === "restarting";
	const busy = !!u.checking || !!u.installing || restarting;
	name.textContent = `${appName()} v${u.current}`;
	check.disabled = busy;
	status.textContent = statusText(u);
	status.classList.toggle(s.error!, !!u.error && !u.checking && !u.installing);

	const i = u.installing;
	bar.hidden = !i;
	if (i) {
		bar.setAttribute("aria-label", installText(i));
		if (i.phase === "downloading" && i.total && i.received != null) {
			bar.max = i.total;
			bar.value = i.received;
		} else bar.removeAttribute("value"); // indeterminate
	}

	// Stays while a newer download runs (the bar above it); Restart switches to it once the server can restart.
	ready.hidden = !u.downloaded;
	const failed = restartState.status === "failed" ? restartState.error : undefined;
	readyText.textContent = !u.downloaded ? "" : failed ? `Restart failed: ${failed}` : `v${u.downloaded} downloaded${u.installing ? "" : " and ready to use."}`;
	readyText.classList.toggle(s.error!, !!failed);
	restart.hidden = !u.downloaded || !!u.installing || !store.restartable;
	restart.disabled = busy;
	restart.textContent = restarting ? "Restarting…" : "Restart";

	const a = i ? undefined : u.available;
	row.hidden = !a || !(a.url || a.installable);
	link.hidden = !a?.url;
	if (a?.url) link.href = a.url;
	go.hidden = !a?.installable;
	go.disabled = busy;
	hint.hidden = !a || a.installable || !a.hint;
	hint.textContent = a?.hint ?? "";
}
