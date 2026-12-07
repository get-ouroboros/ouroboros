// Settings dialog: keep-awake and update-check options that apply to every session and launch (saved in ~/.ouroboros/settings.json).

import type { GlobalSettings, NtfyTestedMessage, Settings, WakeLockStatus } from "@get-ouroboros/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, ui } from "./dom.ts";
import s from "./settings.module.css";
import { APP_NAME } from "./store.ts";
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
	{ key: "allowDisplaySleep", label: "Allow display sleep", hint: "Turn on to let the screen sleep and lock while agents work." },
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
/** The controls backed by the server's settings store: hidden until it sends { type: "settings" }, since a server
 *  started with an updater but no settings store still shows the Updates section. */
const settingsOnly: HTMLElement[] = [];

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
	for (const o of OPTIONS) settingsOnly.push(dialog.appendChild(checkboxRow(o)));
	statusLine = dialog.appendChild(el("p", s.status));
	noticeLine = dialog.appendChild(el("p", s.notice));
	noticeLine.setAttribute("role", "status");
	const updates = updateSection();
	settingsOnly.push(updates.appendChild(checkboxRow(CHECK_UPDATES)));
	dialog.append(updates);
	settingsOnly.push(dialog.appendChild(phoneSection()), statusLine, noticeLine);
	for (const node of settingsOnly) node.hidden = true;
	const actions = dialog.appendChild(el("div", s.actions));
	const close = actions.appendChild(el("button", null, "Done"));
	close.type = "button";
	close.addEventListener("click", () => dialog.close());
	// Done, Escape: save what was typed. Safari doesn't move focus to a clicked button, so no change event fired.
	dialog.addEventListener("close", saveNtfy);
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

type NtfyKey = "ntfyUrl" | "ntfyToken";
let ntfyUrl: HTMLInputElement;
let ntfyToken: HTMLInputElement;
let testResult: HTMLSpanElement;
/** The ntfy values the server last sent, to tell whether a field has unsaved changes. */
const savedNtfy: Record<NtfyKey, string> = { ntfyUrl: "", ntfyToken: "" };

/** Saves the field of `key` if it differs from the saved value. A rejection (an invalid value) comes back with an
 *  "ntfy-" id and is shown in the dialog (showNtfyRejected). */
function saveField(key: NtfyKey) {
	const value = (key === "ntfyUrl" ? ntfyUrl : ntfyToken).value.trim();
	if (value !== savedNtfy[key]) send({ type: "setSettings", settings: { [key]: value }, id: `ntfy-${key}` });
}
function saveNtfy() {
	saveField("ntfyUrl");
	saveField("ntfyToken");
}

/** A labelled text field that saves `key` with setSettings when committed: on change (blur) or Enter. `action`, if
 *  given, sits at the end of the label line, so the input keeps the full width on a phone. A "secret" field is a text
 *  input masked with CSS, not type="password": a password field makes browsers treat the dialog as a login or sign-up
 *  form, autofilling a saved login (which closing the dialog would then save) or offering a generated password or an
 *  email alias in the topic URL field. */
function textField(key: NtfyKey, label: string, type: "url" | "secret", placeholder?: string, action?: HTMLElement) {
	const wrap = el("div", s.field);
	const input = el("input", type === "secret" ? `${s.input} ${s.secret}` : s.input);
	input.type = type === "secret" ? "text" : type;
	input.id = `settings-${key}`;
	input.autocomplete = "off";
	input.autocapitalize = "none";
	input.setAttribute("autocorrect", "off");
	input.spellcheck = false;
	if (placeholder) input.placeholder = placeholder;
	const lab = el("label", s.fieldLabel, label);
	lab.htmlFor = input.id;
	input.addEventListener("change", () => saveField(key));
	input.addEventListener("keydown", (e) => {
		if (e.key === "Enter") saveField(key);
	});
	if (action) {
		const head = el("div", s.fieldHead);
		head.append(lab, action);
		wrap.append(head, input);
	} else wrap.append(lab, input);
	return { wrap, input };
}

/** "Phone notifications": publish finished-work and needs-you events to an ntfy topic. */
function phoneSection(): HTMLElement {
	const section = el("section", s.section);
	section.setAttribute("aria-labelledby", "settings-phone");
	const h = el("h3", s.sectionTitle, "Phone notifications");
	h.id = "settings-phone";
	const random = el("button", `${ui.ghost} ${s.fieldAction}`, "Random topic");
	random.type = "button";
	random.addEventListener("click", () => {
		const bytes = crypto.getRandomValues(new Uint8Array(17));
		const topic = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);
		// Keep a self-hosted server, including a path it is served under (https://example.com/ntfy/<topic>).
		let server = "https://ntfy.sh";
		try {
			const u = new URL(ntfyUrl.value.trim());
			if (u.host !== "ntfy.sh" && /^https?:$/.test(u.protocol)) server = `${u.origin}${u.pathname.replace(/\/[^/]*$/, "")}`;
		} catch {}
		ntfyUrl.value = `${server}/ouroboros-${topic}`;
		ntfyUrl.dispatchEvent(new Event("change"));
	});
	const url = textField("ntfyUrl", "ntfy topic URL", "url", "https://ntfy.sh/your-topic", random);
	ntfyUrl = url.input;
	const token = textField("ntfyToken", "Access token (optional)", "secret");
	ntfyToken = token.input;
	const test = el("button", ui.primary, "Send test");
	test.type = "button";
	testResult = el("span", s.testResult);
	testResult.setAttribute("role", "status");
	testResult.setAttribute("aria-live", "polite");
	test.addEventListener("click", () => {
		testResult.textContent = "";
		testResult.classList.remove(s.bad!);
		// Save the fields, and test them as typed: a value the server rejects is reported by the test too.
		saveNtfy();
		if (!send({ type: "ntfyTest", url: ntfyUrl.value.trim(), token: ntfyToken.value.trim() })) showNtfyTested({ type: "ntfyTested", error: "Not connected." });
	});
	const testRow = el("div", s.testRow);
	testRow.append(test, testResult);
	section.append(
		h,
		url.wrap,
		token.wrap,
		testRow,
		el(
			"p",
			s.hint,
			`Install the ntfy app on your phone and subscribe to this topic. You're notified when a task finishes or an agent needs you, while no ${APP_NAME} page is in the foreground. On ntfy.sh anyone who knows the topic can read it: keep it random, or use your own server with a token.`,
		),
	);
	return section;
}

/** The reply to "Send test": shown next to the button. */
export function showNtfyTested(m: NtfyTestedMessage) {
	if (!testResult) return;
	testResult.textContent = m.error ? m.error : "Sent — check your phone.";
	testResult.classList.toggle(s.bad!, !!m.error);
}

/** A rejected ntfy setting (an "ntfy-" request id): shown in the dialog, since the page's flash line is behind it. */
export function showNtfyRejected(message: string) {
	showNtfyTested({ type: "ntfyTested", error: message });
}

/** Opens the dialog (the sidebar's "Update available" pill does). */
export function openSettings() {
	if (!dialogEl || dialogEl.open) return;
	refreshUpdate();
	dialogEl.showModal();
}

/** Lets the dialog open; the server sent settings or update status, so it has something to show. */
export function enableSettings() {
	button.disabled = false;
}

export function renderSettings(m: SettingsMessage) {
	enableSettings();
	for (const node of settingsOnly) node.hidden = false;
	const { settings, status } = m;
	for (const o of [...OPTIONS, CHECK_UPDATES]) boxes[o.key].checked = settings[o.key] as boolean;
	for (const [key, input] of [["ntfyUrl", ntfyUrl], ["ntfyToken", ntfyToken]] as const) {
		savedNtfy[key] = settings[key] ?? "";
		if (document.activeElement !== input) input.value = savedNtfy[key];
	}
	boxes.allowDisplaySleep.disabled = !settings.preventSleep;
	boxes.allowClosedDisplaySleep.disabled = !settings.preventSleep;
	statusLine.textContent = !status
		? ""
		: status.awake
			? `Keeping the Mac${status.displaySleepBlocked ? " and its display" : ""} awake${status.lidSleepBlocked ? ", even with the display closed" : ""}.`
			: settings.preventSleep
				? "Will keep the Mac awake while agents work."
				: "";
	noticeLine.textContent = status?.notice ?? "";
	noticeLine.hidden = !status?.notice;
}
