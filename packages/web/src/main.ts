// Web UI entry: wires the connection to the store and the views.

// Global tokens and reset first, so component modules (imported below) come after them in the cascade.
import "./global.css";
import { guardPageDrops } from "./attachments.ts";
import { connect, flash, isOnline, send, switchSession, token } from "./connection.ts";
import { renderBtw } from "./btw.ts";
import { $, ensureShell } from "./dom.ts";
import { bindDrafts, restoreDrafts, syncDrafts } from "./drafts.ts";
import { type CustomMessage, dispatchCustom, notifyConnection, notifyState, observeMessage, placeComposerButtons } from "./extend.ts";
import { notifySessions } from "./notify.ts";
import { renderFeedback } from "./feedback.ts";
import { createPanes, migrateLegacyLoop, panes, primaryPane, renderPanes, syncPanes } from "./panes.ts";
import { applyModelPrefs, expectNewSession, isFresh, migrateLegacyPrefs } from "./modelPrefs.ts";
import { initSettings, renderSettings } from "./settings.ts";
import { initSidebar, renderSessions } from "./sidebar.ts";
import { primaryRole, type ServerMessage, store } from "./store.ts";
import { clearPane, renderEvent, setReplaying } from "./transcript.ts";

/** `animateTitle` is false for the state that follows a session's history, so its title appears without typing. */
function renderState(animateTitle = true) {
	const state = store.state;
	const online = isOnline() && !!state;
	document.body.classList.toggle("offline", !online);
	renderPanes();
	if (!state) return;
	if (state.title) showTitle(state.title, animateTitle);
	$("cwd").textContent = state.cwd;
	$("cwd").title = `Working directory${state.yolo ? " (permission prompts are off)" : ""}`;
}

ensureShell();

/** The app name: the server writes it into <title> and the heading (`appName`). */
const BASE_TITLE = document.title;
const heading = document.querySelector("h1")!;
let typing: ReturnType<typeof setTimeout> | undefined;
/** The task title on show; undefined while the page shows the base title. */
let currentTitle: string | undefined;

/**
 * Sets the tab title right away and types the heading over to `title` (erase the differing tail, then type).
 * Undefined restores the base title. Only `animate` (a title set live, by the user or an agent) types it; switching sessions or
 * replaying history swaps it at once.
 */
function showTitle(title?: string, animate = false) {
	if (title === currentTitle) return;
	currentTitle = title;
	const text = title ?? BASE_TITLE;
	document.title = title ? `${title} \u00b7 ${BASE_TITLE}` : BASE_TITLE;
	heading.title = text;
	clearTimeout(typing);
	if (!animate || matchMedia("(prefers-reduced-motion: reduce)").matches) {
		heading.textContent = text;
		return;
	}
	const step = () => {
		const cur = heading.textContent ?? "";
		if (cur === text) return;
		const erase = !text.startsWith(cur);
		heading.textContent = erase ? cur.slice(0, -1) : text.slice(0, cur.length + 1);
		typing = setTimeout(step, erase ? 12 : 28);
	};
	step();
}
/** Titles the page after the task: the first line of the first message sent to the primary role. */
function setTaskTitle(text: string, animate: boolean) {
	const line = text.trim().split("\n", 1)[0]!.trim();
	if (currentTitle || !line) return;
	showTitle(line.length > 60 ? `${line.slice(0, 59).trimEnd()}\u2026` : line, animate);
}

/** A session's history, held until the state that follows it says which panes there are. */
let pendingReplay: ServerMessage[] | undefined;
/** Whether the primary composer got focus after its pane was first made. */
let focused = false;

function replay(events: ServerMessage[]) {
	showTitle(undefined);
	restoreDrafts();
	for (const p of Object.values(panes)) clearPane(p);
	setReplaying(true);
	try {
		for (const e of events) handle(e, true);
	} finally {
		setReplaying(false);
	}
}

/** `replaying` marks events from a session's history, so the title appears without typing. */
/** True when an extension's onServerMessage handler took over the message (a type the page does not know). */
function handle(m: ServerMessage, replaying = false): boolean {
	if (m.type === "user" && m.role === primaryRole() && m.source === "chat") setTaskTitle(m.text, !replaying);
	switch (m.type) {
		case "state": {
			// A fresh session on first load takes the user's last model picks too (as new sessions do).
			if (!store.state && isFresh(m.state)) expectNewSession();
			store.state = m.state;
			applyModelPrefs();
			if (syncPanes().length) bindDrafts();
			const events = pendingReplay;
			pendingReplay = undefined;
			if (events) replay(events);
			renderState(!events);
			if (!focused && primaryPane()) {
				focused = true;
				primaryPane()!.input.focus();
			}
			placeComposerButtons(primaryPane()?.send, primaryPane()?.input);
			notifyState(m.state);
			break;
		}
		case "replay":
			// The server sends the state right after the history; replay once the panes for it exist.
			pendingReplay = m.events;
			break;
		case "models":
			store.models = m.models;
			applyModelPrefs();
			renderState();
			break;
		case "settings": {
			store.settings = m.settings;
			migrateLegacyPrefs(m.settings);
			migrateLegacyLoop(m.settings);
			applyModelPrefs();
			renderSettings(m);
			renderPanes();
			break;
		}
		case "feedback":
			renderFeedback(m);
			break;
		case "rejected":
			flash(m.message);
			renderState();
			break;
		case "btw":
			if (panes[m.role]) renderBtw(m);
			break;
		case "sessions":
			syncDrafts(m.sessions.map((x) => x.id));
			notifySessions(m.sessions);
			renderSessions(m.sessions, m.root);
			break;
		case "dirs":
			// The reply to a listDirs request; its promise (extend.ts request) consumes it.
			break;
		case "sessionCreated":
			expectNewSession();
			switchSession(m.id);
			break;
		default:
			if (dispatchCustom(m as CustomMessage)) return true;
			if (m.type === "cleared" && m.role === primaryRole()) showTitle(undefined);
			renderEvent(m);
	}
	return false;
}

createPanes(renderState);
guardPageDrops();
initSidebar();
initSettings();
renderState();

if (token) {
	connect({
		message: (m) => {
			// Extensions observe after the page has handled the message.
			if (!handle(m)) observeMessage(m as CustomMessage);
		},
		open: () => {
			send({ type: "listModels" });
			notifyConnection(true);
		},
		close: () => {
			renderState();
			notifyConnection(false);
		},
	});
} else {
	document.body.classList.add("offline");
	$("conn").textContent = "Open the URL printed in the terminal; it includes the access token.";
}
