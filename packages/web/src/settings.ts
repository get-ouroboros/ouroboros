// Settings page: keep-awake and update-check options that apply to every session and launch (saved in ~/.ouroboros/settings.json).

import type { GlobalSettings, NtfyTestedMessage, Settings, WakeLockStatus } from "@get-ouroboros/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, icon, ui } from "./dom.ts";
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
let page: HTMLElement;
let hooks: SettingsHooks;
/** The history entry openSettings pushed (it survives Back/Forward and reloads; a typed ?view=settings link has none),
 *  so closing can pop it instead of leaving a stale ?view=settings entry behind. */
const isPushedEntry = () => (history.state as { view?: string } | null)?.view === "settings";
const urlShowsSettings = () => new URL(location.href).searchParams.get("view") === "settings";
/** The controls backed by the server's settings store: hidden until it sends { type: "settings" }, since a server
 *  started with an updater but no settings store still shows the Updates section. */
const settingsOnly: HTMLElement[] = [];

export interface SettingsHooks {
	/** The page opened (or was asked to while open): e.g. close the sessions drawer. */
	onOpen: () => void;
	/** The user closed the page with focus on it: focus the session again; false to fall back to the Settings button. */
	onReturn: () => boolean;
}

export function initSettings(opts: SettingsHooks) {
	hooks = opts;
	button = el("button", `${ui.ghost} ${s.open}`, "Settings");
	button.type = "button";
	button.disabled = true;
	button.id = "settings-open";
	button.title = "Global settings";
	$("sessions").append(button); // after initSidebar, so it sits below the session list

	page = el("section", s.page);
	page.id = "settings";
	page.setAttribute("aria-labelledby", "settings-title");
	page.hidden = true;
	const back = el("button", `${ui.ghost} ${s.back}`);
	back.type = "button";
	back.setAttribute("aria-label", "Back to session");
	back.append(icon({ d: "M10 3.5L5.5 8l4.5 4.5" }), el("span", null, "Back"));
	back.addEventListener("click", () => hide("close"));
	const h = el("h2", s.title, "Settings");
	h.id = "settings-title";
	h.tabIndex = -1;
	const head = el("div", s.head);
	head.append(back, h);
	// The centred column: a wrapper, so a docked panel's margin on the page narrows the room it centres in.
	const inner = page.appendChild(el("div", s.inner));
	inner.append(head, el("p", s.sub, "Apply to every session."));
	for (const o of OPTIONS) settingsOnly.push(inner.appendChild(checkboxRow(o)));
	statusLine = inner.appendChild(el("p", s.status));
	noticeLine = inner.appendChild(el("p", s.notice));
	noticeLine.setAttribute("role", "status");
	const updates = updateSection();
	settingsOnly.push(updates.appendChild(checkboxRow(CHECK_UPDATES)));
	inner.append(updates);
	settingsOnly.push(inner.appendChild(sessionsSection()), inner.appendChild(phoneSection()), statusLine, noticeLine);
	for (const node of settingsOnly) node.hidden = true;
	// On the document, not the page: a click on text (or, in Safari, on a button) leaves focus on the body.
	document.addEventListener("keydown", (e) => {
		if (page.hidden || e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
		hide("close");
	});
	document.body.append(page);
	// Back/forward between the session and ?view=settings entries.
	window.addEventListener("popstate", () => (urlShowsSettings() ? show() : hide("popstate")));
	if (urlShowsSettings()) show();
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
 *  "ntfy-" id and is shown on the page (showNtfyRejected). */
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
 *  input masked with CSS, not type="password": a password field makes browsers treat the page as a login or sign-up
 *  form, autofilling a saved login (which leaving the page would then save) or offering a generated password or an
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

let cleanupInput: HTMLInputElement;
let cleanupError: HTMLParagraphElement;
let savedCleanup = "";

/** Saves the days field if it changed; the server's rejection (an invalid number) comes back with the "cleanup-days" id. */
function saveCleanup() {
	const text = cleanupInput.value.trim();
	cleanupError.hidden = true;
	if (text === savedCleanup) return;
	send({ type: "setSettings", settings: { cleanupPeriodDays: text === "" ? NaN : Number(text) }, id: "cleanup-days" });
}

/** A rejected "keep sessions" value: shown under the field, since the header's flash line is easy to miss from here. */
function showCleanupRejected(message: string) {
	if (!cleanupError) return;
	cleanupError.textContent = message;
	cleanupError.hidden = false;
}

/** "Saved sessions": how long ouroboros (and Claude Code's transcripts) keep old sessions. */
function sessionsSection(): HTMLElement {
	const section = el("section", s.section);
	section.setAttribute("aria-labelledby", "settings-sessions");
	const h = el("h3", s.sectionTitle, "Saved sessions");
	h.id = "settings-sessions";
	const wrap = el("div", s.field);
	cleanupInput = el("input", s.input);
	cleanupInput.type = "number";
	cleanupInput.min = "1";
	cleanupInput.max = "36500";
	cleanupInput.step = "1";
	cleanupInput.id = "settings-cleanupPeriodDays";
	const lab = el("label", s.fieldLabel, "Keep sessions for (days)");
	lab.htmlFor = cleanupInput.id;
	cleanupInput.addEventListener("change", saveCleanup);
	cleanupInput.addEventListener("keydown", (e) => {
		if (e.key === "Enter") saveCleanup();
	});
	cleanupError = el("p", `${s.testResult} ${s.bad}`);
	cleanupError.setAttribute("role", "alert");
	cleanupError.hidden = true;
	wrap.append(lab, cleanupInput, cleanupError);
	section.append(h, wrap, el("p", s.hint, `Saved sessions older than this are deleted when ${APP_NAME} starts, and Claude Code keeps its transcripts (needed to resume a session) at least this long.`));
	return section;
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

/** Shows a rejected setting (by its request id: "ntfy-*" or "cleanup-days") next to its field on the settings page.
 *  Returns whether the id was one of this page's. */
export function handleSettingsRejected(id: string | undefined, message: string): boolean {
	if (id?.startsWith("ntfy-")) showNtfyTested({ type: "ntfyTested", error: message });
	else if (id === "cleanup-days") showCleanupRejected(message);
	else return false;
	return true;
}

/** Opens the settings page (the sidebar's "Update available" pill does) and adds a history entry for ?view=settings. */
export function openSettings() {
	if (!page) return;
	// Already open: still close the drawer it was opened from.
	if (!page.hidden) return hooks.onOpen();
	const url = new URL(location.href);
	url.searchParams.set("view", "settings");
	history.pushState({ view: "settings" }, "", url);
	show();
}

/** Shows the page for the current URL, without touching history. */
function show() {
	if (!page || !page.hidden) return;
	refreshUpdate();
	hooks.onOpen();
	page.hidden = false;
	document.body.dataset.view = "settings";
	button.setAttribute("aria-current", "page");
	page.scrollTop = 0;
	$("settings-title").focus();
}

/**
 * Hides the page and saves what was typed: the replacement for a dialog's close event, since Safari doesn't move
 * focus to a clicked button, so no change event fired.
 * - "close": Back or Escape; pops the entry openSettings pushed (else drops ?view) and focuses the session.
 * - "popstate": the URL already changed (the browser's Back); focuses the session.
 * - "navigate": the user went to a session (or the terminal), which takes focus and may rewrite the URL: drop ?view
 *   from this entry rather than going back, which would race with that.
 */
function hide(reason: "close" | "popstate" | "navigate") {
	if (!page || page.hidden) return;
	saveNtfy();
	saveCleanup();
	const hadFocus = page.contains(document.activeElement) || document.activeElement === document.body;
	page.hidden = true;
	delete document.body.dataset.view;
	button.removeAttribute("aria-current");
	if (reason === "close" && isPushedEntry()) history.back();
	else if (reason !== "popstate") {
		const url = new URL(location.href);
		url.searchParams.delete("view");
		history.replaceState(null, "", url);
	}
	// Back (the page's or the browser's) or Escape returns focus to the session; a navigation moves it itself.
	if (reason !== "navigate" && hadFocus && !hooks.onReturn()) button.focus();
}

/** Leaves the page because the user went to a session or the terminal. Returns whether the page was open. */
export function leaveSettings(): boolean {
	if (!page || page.hidden) return false;
	hide("navigate");
	return true;
}

/** Lets the page open; the server sent settings or update status, so it has something to show. */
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
	savedCleanup = settings.cleanupPeriodDays === undefined ? "" : String(settings.cleanupPeriodDays);
	if (document.activeElement !== cleanupInput) cleanupInput.value = savedCleanup;
	cleanupError.hidden = true;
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
