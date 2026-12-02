// Web UI entry: wires the connection to the store and the views.

// Global tokens and reset first, so component modules (imported below) come after them in the cascade.
import "./global.css";
import { guardPageDrops } from "./attachments.ts";
import { connect, flash, isOnline, send, switchSession, token } from "./connection.ts";
import { renderBtw } from "./btw.ts";
import { $ } from "./dom.ts";
import { initDrafts, restoreDrafts, syncDrafts } from "./drafts.ts";
import { type CustomMessage, dispatchCustom } from "./extend.ts";
import { initLayout, renderLayout } from "./layout.ts";
import { createPanes, panes, renderPanes } from "./panes.ts";
import { initSettings, renderSettings } from "./settings.ts";
import { initSidebar, renderSessions } from "./sidebar.ts";
import { ROLES, type ServerMessage, store } from "./store.ts";
import { clearPane, renderEvent, setReplaying } from "./transcript.ts";

function renderState() {
	const state = store.state;
	const online = isOnline() && !!state;
	document.body.classList.toggle("offline", !online);
	renderPanes();
	renderLayout();
	if (!state) return;
	if (state.title) showTitle(state.title);
	$("cwd").textContent = state.cwd;
	$("cwd").title = `Working directory${state.yolo ? " (permission prompts are off)" : ""}`;
}

/** The app name: the server writes it into <title> and the heading (`appName`). */
const BASE_TITLE = document.title;
const heading = document.querySelector("h1")!;
let typing: ReturnType<typeof setTimeout> | undefined;
/** The task title on show; undefined while the page shows the base title. */
let currentTitle: string | undefined;

/**
 * Sets the tab title right away and types the heading over to `title` (erase the differing tail, then type).
 * Undefined restores the base title. Only `animate` (a new task titled live) types it; switching sessions or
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
/** Titles the page after the task: the first line of the first message sent to the builder. */
function setTaskTitle(text: string, animate: boolean) {
	const line = text.trim().split("\n", 1)[0]!.trim();
	if (currentTitle || !line) return;
	showTitle(line.length > 60 ? `${line.slice(0, 59).trimEnd()}\u2026` : line, animate);
}

/** `replaying` marks events from a session's history, so the title appears without typing. */
function handle(m: ServerMessage, replaying = false) {
	if (m.type === "user" && m.role === "builder" && m.source === "chat") setTaskTitle(m.text, !replaying);
	switch (m.type) {
		case "state":
			store.state = m.state;
			renderState();
			break;
		case "replay":
			showTitle(undefined);
			restoreDrafts();
			for (const r of ROLES) clearPane(panes[r]);
			setReplaying(true);
			try {
				for (const e of m.events) handle(e, true);
			} finally {
				setReplaying(false);
			}
			break;
		case "models":
			store.models = m.models;
			renderState();
			break;
		case "settings":
			renderSettings(m);
			break;
		case "rejected":
			flash(m.message);
			renderState();
			break;
		case "btw":
			renderBtw(m);
			break;
		case "sessions":
			syncDrafts(m.sessions.map((x) => x.id));
			renderSessions(m.sessions);
			break;
		case "sessionCreated":
			switchSession(m.id);
			break;
		default:
			if (dispatchCustom(m as CustomMessage)) break;
			if (m.type === "cleared" && m.role === "builder") showTitle(undefined);
			renderEvent(m);
	}
}

createPanes(renderState);
initDrafts();
guardPageDrops();
initLayout();
initSettings();
initSidebar();
renderState();
panes.builder.input.focus();

if (token) {
	connect({
		message: handle,
		open: () => {
			send({ type: "listModels" });
		},
		close: renderState,
	});
} else {
	document.body.classList.add("offline");
	$("conn").textContent = "Open the URL printed in the terminal; it includes the access token.";
}
