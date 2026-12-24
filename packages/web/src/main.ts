// Web UI entry: wires the connection to the store and the views.

// Global tokens and reset first, so component modules (imported below) come after them in the cascade.
import { appName, badgeLabel, canConnect, connect, createTaskTitle, type CustomMessage, dispatchCustom, dropPendingCommands, dropPendingDraft, dropRejectedDraft, isOnline, notifySessionEvent, notifyState, observeMessage, onNotice, primaryRole, pruneSuggestions, resetCommands, send, setRoleCommands, store, switchSession, syncCommandKinds, takeCreatedDraft } from "@get-ouroboros/ouroboros-client";
import type { ServerMessage } from "@get-ouroboros/ouroboros-protocol";
import "./global.css";
// Names the app and configures the connection before any module reads a storage key or the session.
import "./pageContext.ts";
import { trackKeyboard } from "./keyboard.ts";
import { guardPageDrops, setHostUploadLimit, setMaxUploadMB } from "./attachments.ts";
import { connectionLost, rejectPending } from "./pendingUpload.ts";
import { flash } from "./flash.ts";
import { detachBtw, renderBtw, restoreBtw } from "./btw.ts";
import type { BtwEvent } from "@get-ouroboros/ouroboros-protocol";
import { isUnknownTypeRejection, showOutdated } from "./outdated.ts";
import { renderRemote } from "./remote.ts";
import { $, ensureShell } from "./dom.ts";
import { renderCwd } from "./cwd.ts";
import { renderPullRequests } from "./pullRequests.ts";
import { bindNavigation } from "./navigation.ts";
import { bindDrafts, restoreDrafts, seedDraft, syncDrafts } from "./drafts.ts";
import { bindLeaveSettings, placeComposerButtons } from "./extend.ts";
import { initNotify, notifyActive, notifySessions } from "./notify.ts";
import { renderFeedback, syncDiscuss } from "./feedback.ts";
import { commandsChanged, createPanes, focusPrimaryPane, panes, pinLog, primaryPane, renderPanes, syncPanes } from "./panes.ts";
import { enableSettings, initSettings, leaveSettings, openSettings, renderSettings, handleSettingsRejected, setUploadLimitOverridden, showNtfyTested } from "./settings.ts";
import { closeDrawer, initSidebar, renderSessions, setHostLinks, setUpdateBadge, setVersion } from "./sidebar.ts";
import { refreshUpdate, renderUpdate } from "./update.ts";
import { clearPane, renderEvent, setReplaying, setShownSession, stepSubagent } from "./transcript.ts";
import { subagentStep } from "./subagentKeys.ts";
import { createTyper } from "./typeText.ts";


/** `live` is false for the state that follows a session's history: its title appears without typing, and the tabs don't follow a loop stage. */
function renderState(live = true) {
	const state = store.state;
	const online = isOnline() && !!state;
	document.body.classList.toggle("offline", !online);
	renderPanes(live);
	if (!state) return;
	showTitle(state.title ?? taskTitle.current, live);
	renderPullRequests(state.prs);
	renderCwd(state.cwd, state.yolo, store.hosted);
}

ensureShell();

const heading = document.querySelector("h1")!;
/** Types the heading over to a new title. */
const headingText = createTyper(heading.textContent ?? "", heading);
/** The task title on show; undefined while the page shows the base title. */
let currentTitle: string | undefined;
/** What the page is titled until the session has a generated title: the primary's first message. */
const taskTitle = createTaskTitle();

/**
 * Sets the tab title right away and types the heading over to `title` (erase the differing tail, then type).
 * Undefined restores the base title. Only `animate` (a title set live, by the user or an agent) types it; switching sessions or
 * replaying history swaps it at once.
 */
function showTitle(title?: string, animate = false) {
	if (title === currentTitle) return;
	currentTitle = title;
	const text = title ?? appName();
	document.title = title ? `${title} \u00b7 ${appName()}` : appName();
	heading.title = text;
	headingText.set(text, animate);
}
/** Titles the page after the task (the first message sent to the primary role) while there is no generated title. */
function setTaskTitle(text: string, mid: string | undefined, animate: boolean) {
	taskTitle.add(text, mid);
	showTitle(store.state?.title ?? taskTitle.current, animate);
}

/** A session's history, held until the state that follows it says which panes there are. */
let pendingReplay: ServerMessage[] | undefined;
/** The open side chats' history and the session's id from the replay message, held with it until the state. */
let pendingBtw: { sid: string; events: BtwEvent[] } | undefined;
/** The server version and process id first seen by this page load. */
let seenVersion: string | undefined;
let seenBoot: string | undefined;
/** Reloads when the server process is a different one than this page first saw (a restart keeps the version). */
function checkBoot(boot: string | undefined) {
	if (seenBoot && boot && seenBoot !== boot) location.reload();
	seenBoot ??= boot;
}
/** Whether the primary composer got focus after its pane was first made, or after this page started a session. */
let focused = false;

function replay(events: ServerMessage[]) {
	taskTitle.clear();
	showTitle(undefined);
	renderPullRequests(undefined);
	restoreDrafts();
	// Replaying already while the panes are cleared, so a tool renderer's `removed` is told the replay caused it.
	setReplaying(true);
	try {
		for (const p of Object.values(panes)) clearPane(p);
		for (const e of events) handle(e, true);
	} finally {
		setReplaying(false);
	}
}

/** `replaying` marks events from a session's history, so the title appears without typing. */
/** True when an extension's onServerMessage handler took over the message (a type the page does not know). */
function handle(m: ServerMessage, replaying = false): boolean {
	if (m.type === "user" && m.role === primaryRole() && m.source === "chat" && !m.hidden) setTaskTitle(m.text, m.mid, !replaying);
	switch (m.type) {
		case "state": {
			store.state = m.state;
			// A role on another backend kind has other skills.
			const kindChanged = syncCommandKinds(m.state);
			if (syncPanes().length) bindDrafts();
			for (const role of kindChanged) commandsChanged(role);
			const events = pendingReplay;
			pendingReplay = undefined;
			if (events) replay(events);
			const btw = pendingBtw;
			pendingBtw = undefined;
			if (btw) restoreBtw(btw.sid, btw.events, (role) => panes[role]);
			renderState(!events);
			// Clearing for the replay clamped each log's scroll and queued a scroll event. Pin to the bottom once the pane
			// chrome around the log has its new size, so that event finds the new history pinned rather than unpinning it
			// (which left the previous session's scroll position).
			if (events) for (const p of Object.values(panes)) pinLog(p);
			if (!focused) focused = focusPrimaryPane();
			placeComposerButtons(primaryPane()?.send, primaryPane()?.input);
			notifyState(m.state);
			break;
		}
		case "replay":
			// A reconnect to the same session keeps its windows on the page, and the server resends them: rebuild from the history.
			detachBtw();
			pendingBtw = { sid: m.sessionId, events: m.btw ?? [] };
			setShownSession(m.sessionId);
			// The server sends the state right after the history; replay once the panes for it exist.
			pendingReplay = m.events;
			break;
		case "commands":
			setRoleCommands(m.role, m.commands);
			commandsChanged(m.role);
			break;
		case "models":
			store.models = m.models;
			renderState();
			break;
		case "settings": {
			renderSettings(m);
			if (m.settings.maxUploadMB !== undefined) setMaxUploadMB(m.settings.maxUploadMB);
			break;
		}
		case "uploadLimit":
			setUploadLimit(m.maxFileBytes);
			break;
		case "ntfyTested":
			showNtfyTested(m);
			break;
		case "version":
			// After an upgrade or a restart the server restarts and the socket reconnects to the new process: reload
			// so the page runs its UI (this page's old code could misread a newer protocol). A restart from source keeps
			// the version, so the process's boot id tells it apart.
			if (seenVersion && seenVersion !== m.version) location.reload();
			seenVersion ??= m.version;
			checkBoot(m.boot);
			setVersion(m.version);
			break;
		case "links":
			setHostLinks(m.links);
			break;
		case "restartable":
			store.restartable = m.available !== false;
			store.restartVersion = m.version;
			checkBoot(m.boot);
			refreshUpdate();
			break;
		case "update":
			renderUpdate(m);
			enableSettings();
			setUpdateBadge(badgeLabel(m.status));
			break;
		case "feedback":
			renderFeedback(m);
			break;
		case "rejected":
			dropRejectedDraft(m.id);
			rejectPending(m.id);
			if (handleSettingsRejected(m.id, m.message)) {
				// Shown on the settings page.
			} else if (isUnknownTypeRejection(m.message)) showOutdated(store.restartable);
			else flash(m.message);
			renderState();
			break;
		case "outdated":
			showOutdated(store.restartable);
			break;
		case "btw":
			if (panes[m.role]) renderBtw(m, panes[m.role]);
			break;
		case "sessions":
			store.hosted = m.hosted === true;
			if (store.state) renderCwd(store.state.cwd, store.state.yolo, store.hosted);
			syncDrafts(m.sessions.map((x) => x.id));
			pruneSuggestions(m.sessions.map((x) => x.id));
			notifySessions(m.sessions);
			store.busySessions = m.sessions.filter((x) => x.busy).length;
			renderSessions(m.sessions, m.root, m.folders);
			syncDiscuss();
			break;
		case "dirs":
			// The reply to a listDirs request; its promise (the client's request) consumes it.
			break;
		case "remote":
			renderRemote(m);
			break;
		case "remoteEnabled":
		case "remoteDisabled":
		case "restarted":
			// The reply to /rc, /rc off or /restart; its promise (the client's request) consumes it.
			break;
		case "sessionCreated":
			// The reply to this page's new session (Ctrl+N, a folder's +, /new, /fork): type into it once its state arrives.
			focused = false;
			{
				const draft = takeCreatedDraft();
				if (draft !== undefined) seedDraft(m.id, draft);
			}
			closeDrawer();
			switchSession(m.id);
			// A fork whose agents couldn't all continue the conversation.
			if (m.note) flash(m.note);
			break;
		case "rewound":
			// Other panes were rewound too, or the message was hidden: replay the remaining history once the state that
			// follows arrives.
			if (m.events) pendingReplay = m.events;
			else {
				// When the edit took back the message that titled the page, the state that follows shows the generated
				// title, or the page's base title until the new message arrives.
				if (m.role === primaryRole()) taskTitle.rewind(m.mid);
				renderEvent(m);
			}
			break;
		default:
			if (dispatchCustom(m as CustomMessage)) return true;
			if (m.type === "cleared" && m.role === primaryRole()) {
				taskTitle.clear();
				showTitle(undefined);
			}
			renderEvent(m);
	}
	return false;
}

/** The host's upload limit (undefined: none): the composers follow it, and the setting it replaces is hidden. */
function setUploadLimit(limit: number | "unlimited" | undefined) {
	setHostUploadLimit(limit);
	setUploadLimitOverridden(limit !== undefined);
}

createPanes();
guardPageDrops();
trackKeyboard();
// iOS Safari ignores `user-scalable=no` (index.html), so cancel its pinch gestures to keep the page from zooming.
// Only on touch screens: desktop Safari fires the same events for trackpad pinch, which should still zoom.
if (navigator.maxTouchPoints > 0) {
	for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
}
initSidebar({ onOpenUpdate: openSettings, onPickSession: leaveSettings });
initSettings({ onOpen: closeDrawer, onReturn: focusPrimaryPane });
bindLeaveSettings(leaveSettings);
// Ctrl+/ (Ctrl+Shift+/ back) steps through the sidebar's subagents. Not in the terminal, whose shell has its own Ctrl+/.
document.addEventListener("keydown", (ev) => {
	const dir = subagentStep(ev);
	if (!dir || ev.defaultPrevented || ev.isComposing || document.querySelector("dialog[open]") || document.activeElement?.closest(".xterm")) return;
	// A page covering the panes closes first, so they are laid out when the subagent's scroll position is restored.
	const stepped = stepSubagent(dir, leaveSettings);
	if (stepped) ev.preventDefault();
});
renderState();
initNotify();

bindNavigation();
onNotice(flash);

if (canConnect) {
	connect({
		switched: () => {
			// sessionCreated took its draft before switching to the new session; a switch elsewhere abandons it.
			dropPendingDraft();
			resetCommands();
			leaveSettings();
			detachBtw();
		},
		message: (m) => {
			// Extensions observe after the page has handled the message.
			if (!handle(m)) observeMessage(m as CustomMessage);
			// Only live events come through here: a replayed history is one `replay` message.
			notifySessionEvent(m);
		},
		open: () => {
			// The server may have restarted without onRestart; a restartable one says so again right away.
			store.restartable = false;
			store.restartVersion = undefined;
			// A live server sends the remote message right after; without it the badge from before is stale.
			renderRemote(undefined);
			// Likewise sent again on connect, by a server that still has the option.
			setUploadLimit(undefined);
			send({ type: "listModels" });
			// Asked again on the next "/": the reply to a request from before the drop is lost.
			dropPendingCommands();
			$("conn").textContent = "";
			notifyActive(true);
		},
		close: () => {
			dropPendingDraft();
			connectionLost();
			renderState();
			$("conn").textContent = "Reconnecting…";
		},
	});
} else {
	document.body.classList.add("offline");
	$("conn").textContent = "Open the URL printed in the terminal; it includes the access token.";
}
