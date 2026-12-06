// Settings dialog: keep-awake and update-check options that apply to every session and launch (saved in ~/.ouroboros/settings.json).

import type { GlobalSettings, Settings, WakeLockStatus } from "@get-ouroboros/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, ui } from "./dom.ts";
import s from "./settings.module.css";
import { refreshUpdate, updateSection } from "./update.ts";

export interface SettingsMessage {
	type: "settings";
	settings: Settings;
	status?: WakeLockStatus;
}

type Option = { key: keyof GlobalSettings; label: string; hint: string };

/** Keep-awake options: listed first, followed by the wake lock's status and notice lines. */
const OPTIONS: Option[] = [
	{ key: "preventSleep", label: "Prevent sleep until the task is done", hint: "Keeps the Mac awake while any agent turn or loop is running." },
	{
		key: "allowClosedDisplaySleep",
		label: "Allow system sleep when display is closed",
		hint: "Turn off to stay awake with the lid closed too.",
	},
];
/** Lives in the Updates section, so it is hidden with it on servers that never send update status. */
const CHECK_UPDATES: Option = { key: "checkUpdates", label: "Check for updates automatically", hint: "At startup and every 6 hours. Check now works either way." };

const boxes = {} as Record<keyof GlobalSettings, HTMLInputElement>;
let statusLine: HTMLParagraphElement;
let noticeLine: HTMLParagraphElement;
let button: HTMLButtonElement;
let dialogEl: HTMLDialogElement;

export function initSettings() {
	button = el("button", `${ui.ghost} ${s.open}`, "Settings");
	button.type = "button";
	button.disabled = true;
	button.id = "settings-open";
	button.title = "Global settings";
	$("sessions").append(button); // after initSidebar, so it sits below the session list

	const dialog = el("dialog", ui.dialog);
	dialog.setAttribute("aria-labelledby", "settings-title");
	const h = el("h2", null, "Settings");
	h.id = "settings-title";
	dialog.append(h, el("p", s.sub, "Apply to every session."));
	for (const o of OPTIONS) dialog.append(checkboxRow(o));
	statusLine = dialog.appendChild(el("p", s.status));
	noticeLine = dialog.appendChild(el("p", s.notice));
	noticeLine.setAttribute("role", "status");
	const updates = updateSection();
	updates.append(checkboxRow(CHECK_UPDATES));
	dialog.append(updates);
	const actions = dialog.appendChild(el("div", s.actions));
	const close = actions.appendChild(el("button", null, "Done"));
	close.type = "button";
	close.addEventListener("click", () => dialog.close());
	document.body.append(dialog);
	dialogEl = dialog;
	button.addEventListener("click", () => openSettings());
}

/** A checkbox row for a global setting; changing it sends setSettings. */
function checkboxRow(o: Option): HTMLLabelElement {
	const row = el("label", s.row);
	const box = el("input");
	box.type = "checkbox";
	box.addEventListener("change", () => send({ type: "setSettings", settings: { [o.key]: box.checked } }));
	boxes[o.key] = box;
	const text = el("span");
	text.append(el("span", s.label, o.label), el("span", s.hint, o.hint));
	row.append(box, text);
	return row;
}

/** Opens the dialog (the sidebar's "Update available" pill does). */
export function openSettings() {
	if (!dialogEl || dialogEl.open) return;
	refreshUpdate();
	dialogEl.showModal();
}

export function renderSettings(m: SettingsMessage) {
	button.disabled = false;
	const { settings, status } = m;
	for (const o of [...OPTIONS, CHECK_UPDATES]) boxes[o.key].checked = settings[o.key];
	boxes.allowClosedDisplaySleep.disabled = !settings.preventSleep;
	statusLine.textContent = !status
		? ""
		: status.awake
			? `Keeping the Mac awake${status.lidSleepBlocked ? ", even with the display closed" : ""}.`
			: settings.preventSleep
				? "Will keep the Mac awake while agents work."
				: "";
	noticeLine.textContent = status?.notice ?? "";
	noticeLine.hidden = !status?.notice;
}
