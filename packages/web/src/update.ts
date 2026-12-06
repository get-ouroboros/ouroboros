// "Updates" section of the Settings dialog: the version, the last check and, when a newer one exists, a button that
// has the server download it and restart. Hidden until the server sends its first { type: "update" } message.

import type { SessionSummary, UpdateStatus } from "@zolbooo/ouroboros-protocol";
import { confirmDialog } from "./confirm.ts";
import { send } from "./connection.ts";
import { el, ui } from "./dom.ts";
import s from "./update.module.css";
import { installText, statusText } from "./updateText.ts";

export interface UpdateMessage {
	type: "update";
	status: UpdateStatus;
}

const section = el("section", s.section);
section.hidden = true;
section.setAttribute("aria-label", "Updates");
let latest: UpdateStatus | undefined;
/** How many sessions were working in the last sessions message (an update stops their agents). */
let busyCount = 0;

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
section.append(head, status, bar, row, hint);

/** The section's element, for the Settings dialog to place. */
export const updateSection = () => section;

export function noteBusy(sessions: SessionSummary[]) {
	busyCount = sessions.filter((x) => x.busy).length;
}

async function install(u: UpdateStatus) {
	const a = u.available;
	if (!a) return;
	const warn = busyCount ? ` ${busyCount} session${busyCount === 1 ? " is" : "s are"} working; their agents will be stopped.` : "";
	const ok = await confirmDialog({
		title: `Update to v${a.version}?`,
		body: `Ouroboros will download the update and restart. Open pages reconnect automatically.${warn}`,
		confirmLabel: "Update and restart",
	});
	if (ok) send({ type: "installUpdate" });
}

/** Re-renders from the last status (the "checked 5 minutes ago" text ages while the dialog is closed). */
export function refreshUpdate() {
	if (latest) renderUpdate({ type: "update", status: latest });
}

/** Updates the section's nodes in place, so focus, the live region and the progress transition survive. */
export function renderUpdate(m: UpdateMessage) {
	const u = (latest = m.status);
	section.hidden = false;
	const busy = !!u.checking || !!u.installing;
	name.textContent = `Ouroboros v${u.current}`;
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

	const a = i ? undefined : u.available;
	row.hidden = !a || !(a.url || a.installable);
	link.hidden = !a?.url;
	if (a?.url) link.href = a.url;
	go.hidden = !a?.installable;
	go.disabled = busy;
	hint.hidden = !a || a.installable || !a.hint;
	hint.textContent = a?.hint ?? "";
}
