// Left sidebar: the sessions this server runs, under one heading per folder (the launch directory, the root, has one while it is among the folders or a session runs there); each heading's "+" starts a session there, and dragging a heading (or Alt+Up/Down on its "+") reorders the folders. Click one to switch to it; "Open folder…" starts one elsewhere.
// Under the session on show it lists the latest turn's subagents of each agent (see transcript.ts).
// On wide screens it can be collapsed (remembered per browser); on narrow ones it is a drawer.

import { prBadge } from "./pullRequests.ts";
import { appName, armDraft, closeChoices, closeTarget, groupSessions, relativeTo, dirChoices, dropPendingDraft, openTarget, paneRoles, pref, primaryRole, roleLabel, send, sessionId, switchSession } from "@get-ouroboros/ouroboros-client";
import type { HostLink, Role, SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { confirmDialog } from "./confirm.ts";
import { version } from "../package.json";
import { versionText } from "./versionLabel.ts";
import { $, el, icon, ui } from "./dom.ts";
import s from "./sidebar.module.css";
import { openFolderDialog } from "./workspaces.ts";
import { sessionKeys } from "./sessionKeys.ts";
import { bindSessionGroupLabel } from "./extend.ts";
import { bindSessionGrouping, hostGroups, type HostSessionGroup, type SessionGroupAction } from "./sessionGroups.ts";
import { createHostLinks } from "./hostLinks.ts";
import { createTyper, type Typer } from "./typeText.ts";

/** The session hotkeys here: Ctrl+1..9 and Ctrl+N on the Mac, Alt+1..9 and Alt+N on Windows, Ctrl+Alt+1..9 and Ctrl+Alt+N on Linux. */
const KEYS = sessionKeys(navigator.platform);

let list: HTMLUListElement;
let nav: HTMLElement;
/** The ids of the sessions in display order (across groups), as last rendered: the hotkeys pick from it. */
let displayedIds: string[] = [];
let versionLabel: HTMLElement;
/** The host's own links, above the version; hidden while there are none. */
const hostLinks = createHostLinks();
const topLinks = createHostLinks("top");
/** "Update available" button under the version; opens Settings, where the update can be installed. */
const updatePill = el("button", s.updatePill, "Update available");
updatePill.type = "button";
updatePill.hidden = true;
let toggle: HTMLButtonElement;
let folderButton: HTMLButtonElement;
/** The launch directory, once a sessions message has brought it. */
let root: string | undefined;
/** Folders that have had a session, so closing a folder's last session keeps its heading: the server's list (which a
 *  resumed workspace restores) when it sends one, else the ones seen here since the root was set. */
const seenFolders = new Set<string>();
/** The lone group's heading (shown when the server has no workspace root), as rendered, and the text it shows. */
let loneHeading: HTMLHeadingElement | undefined;
let loneLabel = bindSessionGroupLabel((label) => {
	loneLabel = label;
	if (loneHeading) setHeading(loneHeading, label);
});
/** Shows `text` in a group heading; a blank one is hidden from screen readers (the "+" keeps its place at the row's end). */
function setHeading(h: HTMLHeadingElement, text: string) {
	h.textContent = text;
	if (text.trim()) h.removeAttribute("aria-hidden");
	else h.setAttribute("aria-hidden", "true");
}
/** Whether the server has a workspace root, so folder workspaces ("/open", "Open folder…") are available. */
export const hasWorkspace = () => root !== undefined;
/** The open folder (the launch directory, or one that has had a session) whose last path segment is `name`. */
export const openFolder = (name: string) => [root, ...seenFolders].find((d) => d?.split("/").filter(Boolean).at(-1) === name);
const collapsedPref = pref("sidebar", "open", ["open", "collapsed"]);
const narrow = matchMedia("(max-width: 640px)");
/** Called when the user picks a session (even the current one); true when that closed a page covering the panes. */
let onPickSession: () => boolean = () => false;
/** The open session menu (at most one), with its trigger. */
let openMenu: { trigger: HTMLButtonElement; menu: HTMLElement } | null = null;

function closeMenu(refocus = false) {
	if (!openMenu) return;
	openMenu.menu.hidden = true;
	openMenu.trigger.setAttribute("aria-expanded", "false");
	if (refocus) openMenu.trigger.focus();
	openMenu = null;
}

/** A "⋯" button (styled `triggerClass`) with its dropdown, which focuses its first item on open. Returns the wrapper and the
 *  menu, for the caller to fill with `menuItem`s. */
function menuShell(label: string, triggerClass: string): { wrap: HTMLElement; menu: HTMLElement } {
	const wrap = el("div", s.menuWrap);
	const trigger = wrap.appendChild(el("button", `${ui.ghost} ${triggerClass}`));
	trigger.type = "button";
	trigger.title = "More";
	trigger.setAttribute("aria-label", label);
	trigger.setAttribute("aria-haspopup", "menu");
	trigger.setAttribute("aria-expanded", "false");
	trigger.append(icon("more"));
	const menu = wrap.appendChild(el("div", s.menu));
	menu.setAttribute("role", "menu");
	menu.hidden = true;
	trigger.addEventListener("click", () => {
		const wasOpen = openMenu?.menu === menu;
		closeMenu();
		if (wasOpen) return;
		menu.hidden = false;
		trigger.setAttribute("aria-expanded", "true");
		openMenu = { trigger, menu };
		menu.querySelector<HTMLElement>(`.${s.menuItem}`)?.focus();
	});
	menu.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		e.stopPropagation();
		closeMenu(true);
	});
	return { wrap, menu };
}

function menuItem(menu: HTMLElement, glyph: Parameters<typeof icon>[0], text: string): HTMLButtonElement {
	const item = menu.appendChild(el("button", s.menuItem));
	item.type = "button";
	item.setAttribute("role", "menuitem");
	item.append(icon(glyph), el("span", null, text));
	return item;
}

/**
 * The row's "⋯" button and its dropdown: Copy session ID, and Close session (see `closeSession`).
 */
function sessionMenu(session: SessionSummary, name: string): HTMLElement {
	const { wrap, menu } = menuShell(`More actions for ${name}`, s.rowAction!);
	const copy = menuItem(menu, "copy", "Copy session ID");
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(session.id).then(
			() => {
				copy.replaceChildren(icon("check"), el("span", null, "Copied"));
				setTimeout(() => closeMenu(true), 600);
			},
			() => closeMenu(true),
		);
	});
	menuItem(menu, "cross", "Close session").addEventListener("click", () => {
		closeMenu();
		void closeSession(session);
	});
	return wrap;
}

/** The folder heading's "⋯" button: Close folder (see `closeFolder`). */
function folderMenu(cwd: string, label: string, sessions: SessionSummary[]): HTMLElement {
	const { wrap, menu } = menuShell(`More actions for ${label || "this folder"}`, s.groupMore!);
	menuItem(menu, "cross", "Close folder").addEventListener("click", () => {
		closeMenu();
		void closeFolder(cwd, sessions);
	});
	return wrap;
}

/** The current session's subagents, kept across re-renders of the session list. */
const agents = el("div", s.agents);
const roleSlots: Partial<Record<Role, HTMLElement>> = {};
/** aria-expanded on the current session's button, only while it has subagents to show. */
function syncCurrentPick() {
	const pick = list?.querySelector<HTMLElement>(`.${s.pick}[aria-current]`);
	if (!pick) return;
	const has = Object.values(roleSlots).some((x) => !x!.hidden);
	if (has) pick.setAttribute("aria-expanded", String(!agents.hidden));
	else pick.removeAttribute("aria-expanded");
}

/** A role's slot under the current session, made on first use and kept in the panes' order. */
function slotFor(role: Role): HTMLElement {
	let slot = roleSlots[role];
	if (!slot) {
		slot = el("section", s.roleAgents);
		slot.dataset.role = role;
		slot.hidden = true;
		roleSlots[role] = slot;
	}
	slot.toggleAttribute("data-primary", role === primaryRole());
	if (slot.parentNode !== agents) {
		agents.append(slot);
		for (const r of paneRoles()) if (roleSlots[r]) agents.append(roleSlots[r]);
	}
	return slot;
}

/** Unfold the current session's subagent list (re-clicking the session folds it), as the subagent hotkey picks from it. */
export function unfoldAgents() {
	agents.hidden = false;
	syncCurrentPick();
}

/** Whether the sidebar is showing: on narrow screens the drawer is open, otherwise it is not collapsed. */
const isShown = () => (narrow.matches ? nav.classList.contains(s.open!) : !nav.classList.contains(s.collapsed!));

function syncToggle() {
	toggle.setAttribute("aria-expanded", String(isShown()));
	toggle.title = isShown() ? "Hide sessions" : "Show sessions";
}

function setShown(show: boolean) {
	if (narrow.matches) nav.classList.toggle(s.open!, show);
	else {
		nav.classList.toggle(s.collapsed!, !show);
		collapsedPref.set(show ? "open" : "collapsed");
	}
	nav.inert = !isShown();
	syncToggle();
}

/**
 * Modifier+1..9 (see `KEYS`) switches to the Nth listed session; holding the modifier alone for a moment shows the
 * numbers. Modifier+N starts a session in the folder of the one on show (as /new does).
 */
function initSessionHotkeys() {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hide = () => {
		clearTimeout(timer);
		timer = undefined;
		nav.classList.remove(s.keys!);
	};
	document.addEventListener(
		"keydown",
		(ev) => {
			if (ev.isComposing || document.querySelector("dialog[open]")) return;
			const pick = KEYS.keyDown(ev, displayedIds, sessionId ?? onShow?.session.id);
			if (pick === "hide") return hide();
			if (pick === "new") {
				hide();
				// In an xterm terminal (the opt-in terminal package) the keys are the shell's (Ctrl+N is the next history line there).
				if (document.activeElement?.closest(".xterm")) return;
				ev.preventDefault();
				ev.stopPropagation();
				// A held key repeats: one session per press.
				if (!ev.repeat) newSessionHere();
				return;
			}
			if (pick === "keep") return;
			if (pick === "reveal") {
				if (timer === undefined && !nav.classList.contains(s.keys!)) {
					timer = setTimeout(() => {
						timer = undefined;
						nav.classList.add(s.keys!);
					}, 200);
				}
				return;
			}
			ev.preventDefault();
			ev.stopPropagation();
			// Even the session on show: the hotkey brings it back from a page covering the panes.
			onPickSession();
			if (pick.switch) {
				// As a click on the session does: show the new session's subagents, even if the last one's were folded.
				agents.hidden = false;
				switchSession(pick.id);
			}
			// The badges stay while the modifier is held.
		},
		true,
	);
	document.addEventListener("keyup", (ev) => {
		const up = KEYS.keyUp(ev.key, nav.classList.contains(s.keys!));
		if (!up) return;
		if (up.preventDefault) ev.preventDefault();
		hide();
	});
	window.addEventListener("blur", hide);
	// A Ctrl+click (the context menu on the Mac) can swallow the Control keyup.
	document.addEventListener("pointerdown", hide, true);
	document.addEventListener("contextmenu", hide, true);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) hide();
	});
}

/** `onPickSession`: the user chose a session (even the current one), so a page covering the panes should close;
 *  returns whether one did. */
export function initSidebar(opts: { onOpenUpdate: () => void; onPickSession: () => boolean }) {
	onPickSession = opts.onPickSession;
	updatePill.addEventListener("click", opts.onOpenUpdate);
	nav = $("sessions");
	nav.className = s.sidebar;
	initSessionHotkeys();
	if (collapsedPref.get() === "collapsed") nav.classList.add(s.collapsed!);
	folderButton = el("button", s.new, "Open folder…");
	folderButton.type = "button";
	folderButton.title = "Start a session in a folder inside the launch directory";
	folderButton.hidden = true;
	folderButton.addEventListener("click", () => {
		if (root !== undefined) openFolderDialog(root);
	});
	list = el("ul", s.list);
	initFolderDrops();
	nav.append(topLinks.el, folderButton, list, hostLinks.el, (versionLabel = el("p", s.version, versionText(appName(), version))), updatePill);
	document.addEventListener("pointerdown", (e) => {
		if (openMenu && !openMenu.menu.parentElement!.contains(e.target as Node)) closeMenu();
	});

	// Always in the header: collapses/expands the sidebar on wide screens, opens/closes the drawer on narrow ones.
	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.setAttribute("aria-controls", "sessions");
	toggle.append(icon("sidebar"), el("span", null, "Sessions"));
	toggle.addEventListener("click", () => setShown(!isShown()));
	$("top").prepend(toggle);
	// A subagent shows in its pane: leave a page covering the panes first (capture, before the row's own handler), so
	// the panes are laid out when it restores the subagent's scroll position.
	nav.addEventListener(
		"click",
		(e) => {
			if ((e.target as HTMLElement).closest(`.${s.agents} button`)) onPickSession();
		},
		true,
	);
	nav.addEventListener("click", (e) => {
		// Picking another session or a subagent closes the drawer (re-clicking the current one only folds its list).
		const t = e.target as HTMLElement;
		if (narrow.matches && t.closest(`.${s.pick}:not([aria-current]), .${s.agents} button`)) setShown(false);
	});
	narrow.addEventListener("change", () => {
		nav.classList.remove(s.open!);
		nav.inert = !isShown();
		syncToggle();
	});
	nav.inert = !isShown();
	syncToggle();
	// Only animate changes made after the first paint.
	requestAnimationFrame(() => nav.classList.add(s.ready!));
}

/**
 * Put a role's subagent list (or nothing) under the current session's entry. Role headings show only when
 * both agents have subagents.
 */
export function setRoleAgents(role: Role, content: HTMLElement | null) {
	const slot = slotFor(role);
	slot.replaceChildren();
	if (content) slot.append(el("h3", s.roleLabel, roleLabel(role)), content);
	slot.hidden = !content;
	const shown = Object.values(roleSlots).filter((x) => !x!.hidden);
	agents.dataset.both = String(shown.length > 1);
	syncCurrentPick();
}

/** A session's status dot: idle, working (the secondary agent's colour when only it works), or waiting for peers. */
function sessionDot(x: SessionSummary): HTMLElement {
	const dot = el("span", `${s.dot}${x.busy ? ` ${s.busy}` : ""}${x.busy && x.peerWait ? ` ${s.peerWait}` : ""}`);
	dot.setAttribute("aria-hidden", "true");
	if (x.busy && x.busyPrimary === false) dot.dataset.secondary = "";
	return dot;
}

/** What a busy session's dot means, for screen readers. */
const busyNote = (x: SessionSummary) => el("span", s.srOnly, x.peerWait ? " (waiting for other sessions)" : " (working)");

/** Each listed session's name, kept across renders (which replace the list): a renamed session types its new name like
 *  the page heading does, and a render mid-way carries on in the new entry. */
const names = new Map<string, Typer>();

/** A session's name: shown at once the first time, typed over when it changes. */
function sessionName(id: string, name: string): HTMLElement {
	const span = el("span", s.name);
	const typer = names.get(id) ?? createTyper(name);
	names.set(id, typer);
	typer.attach(span);
	typer.set(name, true);
	return span;
}

/** One session's entry. */
function sessionItem(x: SessionSummary, current: string | undefined, index: number): HTMLLIElement {
	const li = el("li", s.item);
	const row = li.appendChild(el("div", s.row));
	const name = x.title ?? x.lastTask?.trim().split("\n", 1)[0] ?? "New session";
	const pick = el("button", s.pick);
	pick.type = "button";
	pick.title = name;
	if (x.id === current) pick.setAttribute("aria-current", "true");
	pick.append(sessionDot(x), sessionName(x.id, name));
	if (x.tasks) {
		const n = el("span", s.tasks, String(x.tasks));
		n.title = `${x.tasks} background task${x.tasks === 1 ? "" : "s"} running`;
		n.setAttribute("aria-label", n.title);
		pick.append(n);
	}
	if (x.prs?.length) pick.append(prBadge(x.prs));
	if (x.busy) pick.append(busyNote(x));
	if (index < 9) {
		const key = el("kbd", s.key, String(index + 1));
		key.setAttribute("aria-hidden", "true");
		pick.append(key);
		pick.setAttribute("aria-keyshortcuts", KEYS.shortcut(index));
	}
	// Re-clicking the current session folds or unfolds its subagent list.
	pick.addEventListener("click", () => {
		// Leaving the settings page for the current session shows it as it was, rather than folding its subagents.
		const left = onPickSession();
		agents.hidden = x.id === current ? (left ? agents.hidden : !agents.hidden) : false;
		syncCurrentPick();
		// Back to the current session from a page: the drawer would cover it.
		if (left) closeDrawer();
		if (x.id !== current) switchSession(x.id);
	});
	row.append(pick, sessionMenu(x, name));
	if (x.id === current) li.append(agents);
	return li;
}

/** The placeholder entry for the lone blank session on show (see isBlankOnly): no menu, no hotkey. Clicking it leaves
 *  a page covering the panes, as clicking the current session does. */
function blankItem(x: SessionSummary): HTMLLIElement {
	const li = el("li", s.item);
	const row = li.appendChild(el("div", s.row));
	const pick = row.appendChild(el("button", s.pick));
	pick.type = "button";
	pick.setAttribute("aria-current", "true");
	pick.append(sessionDot(x), sessionName(x.id, "New session"));
	if (x.busy) pick.append(busyNote(x));
	pick.addEventListener("click", () => {
		if (onPickSession()) closeDrawer();
	});
	return li;
}

/** The session on show and the neighbour closing it moves to (none when it is the only session: the server then opens a
 *  fresh one in its directory), as of the last render. */
let onShow: { session: SessionSummary; fallback?: string } | undefined;

/** Close a session, confirming first if it is working; closing the one on show moves to its neighbour. */
async function closeSession(session: SessionSummary) {
	// Fixed when the close starts, not after the confirm dialog.
	const fallback = session.id === onShow?.session.id ? onShow.fallback : undefined;
	if (session.busy && !(await confirmDialog({ title: "Stop and close this session?", body: "This session is still working. Closing it stops the current turn.", confirmLabel: "Stop and close" }))) return;
	send({ type: "closeSession", id: session.id });
	if (fallback) switchSession(fallback);
}

/** Close a folder and its listed sessions, confirming first when it has any; leaves the session on show if it is in the folder. */
async function closeFolder(cwd: string, sessions: SessionSummary[]) {
	const inFolder = (x: SessionSummary) => relativeTo(x.cwd, cwd) === "";
	const leaving = onShow !== undefined && inFolder(onShow.session);
	// The first listed session outside the folder, in display order.
	const fallback = leaving ? displayedIds.map((id) => last?.[0].find((x) => x.id === id)).find((x) => x && !inFolder(x)) : undefined;
	if (sessions.length) {
		const busy = sessions.some((x) => x.busy);
		const n = sessions.length;
		const body = `Its ${n === 1 ? "session" : `${n} sessions`} will close.${busy ? " Closing stops their current turns." : ""}`;
		if (!(await confirmDialog({ title: "Close this folder?", body, confirmLabel: busy ? "Stop and close" : "Close folder" }))) return;
	}
	// Not connected: the folder stays, and so does the session on show.
	if (send({ type: "closeFolder", folder: cwd }) && fallback) switchSession(fallback.id);
}

/** Close the drawer on narrow screens (a new session is on its way); the wide-screen sidebar stays as it is. */
export function closeDrawer() {
	if (narrow.matches && isShown()) setShown(false);
}

/** Close the session on show (the composer's /exit). */
export async function closeCurrentSession(): Promise<void> {
	if (onShow) await closeSession(onShow.session);
}

/** The composer's "/close [folder]": closes the folder of the session on show, or the open folder `typed` names (see
 *  closeTarget), as the folder heading's "Close folder" does. Returns an error to flash. */
export function closeTyped(typed?: string): string | undefined {
	if (root === undefined) return "The server has no workspace folder.";
	const target = closeTarget(root, onShow?.session.cwd, typed, seenFolders);
	if ("error" in target) return target.error;
	// The sessions its heading lists: none for a lone blank placeholder (see renderSessions).
	const listed = last && !isBlankOnly(last[0]) ? last[0] : [];
	void closeFolder(target.folder, listed.filter((x) => relativeTo(x.cwd, target.folder) === ""));
}

/** The composer's "/close" completions (see closeChoices); none when the server has no workspace. */
export const closeFolderChoices = (raw: string) => (root === undefined ? [] : closeChoices(root, onShow?.session.cwd, seenFolders, raw));

/** Start a session in the folder of the one on show (the composer's /new), with an optional first message. */
export function newSessionHere(prompt?: string, loop?: boolean): boolean;
export function newSessionHere(start: NewSessionStart): boolean;
export function newSessionHere(start?: string | NewSessionStart, loop?: boolean): boolean {
	return typeof start === "object" ? newSession(onShow?.session.cwd, start) : newSession(onShow?.session.cwd, start, loop);
}

/** The composer's "/open" completions for `raw`; none when the server has no workspace. */
export const openChoices = (raw: string, refresh: () => void) => (root === undefined ? [] : dirChoices(root, onShow?.session.cwd, raw, refresh));

/** The composer's "/open [folder]": a new session in the folder, or the folder dialog without one. Returns an error to flash. */
export function openTyped(typed?: string): string | undefined {
	if (root === undefined) return "The server has no workspace folder.";
	if (!typed) return void openFolderDialog(root);
	const dir = openTarget(root, onShow?.session.cwd, typed);
	if (dir === undefined) return "That folder is outside the workspace.";
	newSession(dir);
}

/** How a new session starts: `prompt`, a first message to send (as a loop task with `loop`), or `draft`, text left
 *  unsent in its composer (see takeCreatedDraft); `onCreated` runs once the server has made it (not when it rejects
 *  the request). */
export type NewSessionStart = ({ prompt: string; loop?: boolean; draft?: never } | { draft: string; prompt?: never; loop?: never }) & {
	onCreated?: () => void;
};

/** Start a session in `cwd` (the default directory when omitted or the server has no workspace root), with an optional
 *  first message to send, or a NewSessionStart. Returns whether the request went out. */
export function newSession(cwd?: string, prompt?: string, loop?: boolean): boolean;
export function newSession(cwd: string | undefined, start: NewSessionStart): boolean;
export function newSession(cwd?: string, start?: string | NewSessionStart, loop?: boolean): boolean {
	const dir = (root !== undefined && cwd) || undefined;
	const opts: { prompt?: string; loop?: boolean; draft?: string; onCreated?: () => void } = typeof start === "object" ? start : { prompt: start, loop };
	const { draft, prompt } = opts;
	const rid = armDraft(draft, opts.onCreated);
	const sent = send({ type: "newSession", cwd: dir, ...(rid && { id: rid }), ...(prompt && { prompt, loop: opts.loop }) });
	if (!sent) dropPendingDraft();
	return sent;
}

/** A lone untitled session with nothing in it yet (a fresh launch, or what closing the last session leaves): not listed
 *  as a session, only as a "New session" placeholder under its folder (blankItem). */
const isBlankOnly = (xs: SessionSummary[]) => xs.length === 1 && !!xs[0]!.empty && !xs[0]!.title;

/** Drag data type of a dragged folder group (not "Files", so attachment drops and guardPageDrops ignore it). */
const FOLDER_DRAG = "application/x-ouroboros-folder";
/** The arguments of the last render, to render again after a local reorder. */
let last: Parameters<typeof renderSessions> | undefined;
// A host's grouping (setSessionGrouping) changed or asks for a new render.
bindSessionGrouping(() => {
	if (last) renderSessions(...last);
});
/** The cwd of the group being dragged; renders wait until the drag ends (replacing the list would detach its source). */
let dragging: string | undefined;
let renderHeld = false;
/** The folders (cwds) in display order, as last rendered. */
let groupCwds: string[] = [];

/** The folder order with `cwd`'s group inserted before the group at `at` (groupCwds.length: at the end), or undefined
 *  when that leaves the order as it is. */
function reordered(cwd: string, at: number): string[] | undefined {
	const from = groupCwds.indexOf(cwd);
	if (from < 0 || at < 0 || at > groupCwds.length || at === from || at === from + 1) return undefined;
	const order = groupCwds.filter((c) => c !== cwd);
	order.splice(at > from ? at - 1 : at, 0, cwd);
	return order;
}

/** Shows folder `order` at once and tells the server. */
function applyOrder(order: string[]) {
	seenFolders.clear();
	for (const c of order) seenFolders.add(c);
	send({ type: "reorderFolders", folders: order });
	if (last) renderSessions(last[0], last[1]);
}

/** Where a folder dropped at `y` goes: before the group whose middle is below it (the gaps between groups count too). */
function dropIndex(y: number): number {
	const groups = [...list.children] as HTMLElement[];
	const i = groups.findIndex((g) => {
		const r = g.getBoundingClientRect();
		return y < r.top + r.height / 2;
	});
	return i < 0 ? groups.length : i;
}

const clearDrop = () => {
	for (const x of list.querySelectorAll(`.${s.dropBefore}, .${s.dropAfter}`)) x.classList.remove(s.dropBefore!, s.dropAfter!);
};

/** Ends a drag: clears its marks and shows any render held back during it. */
function endDrag() {
	dragging = undefined;
	clearDrop();
	list.querySelector(`.${s.dragging}`)?.classList.remove(s.dragging!);
	if (renderHeld && last) {
		renderHeld = false;
		renderSessions(...last);
	}
}

/** Whether `e` carries a folder group being dragged here. */
const isFolderDrag = (e: DragEvent) => dragging !== undefined && !!e.dataTransfer?.types.includes(FOLDER_DRAG);

/** Drag-and-drop of folder groups over the whole list, so drops in the gaps between groups and in the empty space
 *  below them (the list grows down to the footer) land too. */
function initFolderDrops() {
	list.addEventListener("dragover", (e) => {
		if (!isFolderDrag(e)) return;
		e.preventDefault();
		e.dataTransfer!.dropEffect = "move";
		const at = dropIndex(e.clientY);
		clearDrop();
		if (!reordered(dragging!, at)) return;
		const groups = list.children;
		if (at < groups.length) groups[at]!.classList.add(s.dropBefore!);
		else groups[groups.length - 1]?.classList.add(s.dropAfter!);
	});
	list.addEventListener("dragleave", (e) => {
		if (!list.contains(e.relatedTarget as Node | null)) clearDrop();
	});
	list.addEventListener("drop", (e) => {
		if (!isFolderDrag(e)) return;
		e.preventDefault();
		const from = dragging!;
		const at = dropIndex(e.clientY);
		const target = groupCwds[at];
		// Render what arrived during the drag first, so the move applies to the latest folders.
		endDrag();
		const order = reordered(from, target === undefined ? groupCwds.length : groupCwds.indexOf(target));
		if (order) applyOrder(order);
	});
}

/** Wires dragging `head` (the heading row of the group in `li`) to reorder it among the groups. */
function makeDraggable(li: HTMLElement, head: HTMLElement, cwd: string) {
	head.classList.add(s.grab!);
	head.draggable = true;
	let fromButton = false;
	head.addEventListener("pointerdown", (e) => {
		fromButton = !!(e.target as HTMLElement).closest("button");
	});
	head.addEventListener("dragstart", (e) => {
		if (fromButton || !e.dataTransfer) return e.preventDefault();
		dragging = cwd;
		e.dataTransfer.setData(FOLDER_DRAG, cwd);
		e.dataTransfer.effectAllowed = "move";
		e.dataTransfer.setDragImage(head, 8, 8);
		li.classList.add(s.dragging!);
	});
	// Not fired after a drop that already ended the drag (dragging is cleared then).
	head.addEventListener("dragend", () => {
		if (dragging !== undefined) endDrag();
	});
}

/** A host group's entry: its heading with the action buttons, a line for each disabled action's hint, then its sessions
 *  (or its `empty` text). `index` keeps the hint ids apart. */
function hostGroupItem(g: HostSessionGroup, index: number, item: (x: SessionSummary) => HTMLLIElement): HTMLLIElement {
	const li = el("li", s.group);
	const head = li.appendChild(el("div", s.groupHead));
	const label = head.appendChild(el("h3", s.groupLabel));
	setHeading(label, g.label);
	if (g.title) label.title = g.title;
	const notes: HTMLElement[] = [];
	for (const [i, a] of (g.actions ?? []).entries()) {
		const note = a.disabled && a.hint ? el("p", s.groupNote, a.hint) : undefined;
		if (note) {
			note.id = `session-group-${index}-${i}-note`;
			notes.push(note);
		}
		head.append(hostAction(g, a, note?.id));
	}
	li.append(...notes);
	if (g.sessions.length) li.appendChild(el("ul", s.groupList)).append(...g.sessions.map(item));
	else if (g.empty) li.appendChild(el("p", s.groupNote, g.empty));
	return li;
}

/** One action button in a host group's heading; a disabled one stays focusable but does nothing. */
function hostAction(g: HostSessionGroup, a: SessionGroupAction, noteId?: string): HTMLButtonElement {
	const b = el("button", `${ui.ghost} ${s.groupAdd}`);
	b.type = "button";
	b.dataset.group = g.key;
	b.dataset.action = a.id;
	b.title = a.hint ?? a.label;
	b.setAttribute("aria-label", a.label);
	if (a.disabled) b.setAttribute("aria-disabled", "true");
	if (noteId) b.setAttribute("aria-describedby", noteId);
	b.append(a.icon instanceof SVGElement ? a.icon : icon(a.icon ?? "plus"));
	b.addEventListener("click", () => {
		if (a.disabled) return;
		try {
			a.onClick(g);
		} catch (err) {
			console.error(`session group action "${a.id}" failed`, err);
		}
	});
	return b;
}

export function renderSessions(next: SessionSummary[], nextRoot?: string, folders?: string[]) {
	last = [next, nextRoot, folders];
	if (dragging !== undefined) {
		renderHeld = true;
		return;
	}
	// The session on show was closed elsewhere: move to the first one.
	if (sessionId && next.length && !next.some((x) => x.id === sessionId)) return switchSession(next[0]!.id);
	// The session shown: the one in the URL (known to be listed by now), else the server's default (the first).
	const current = sessionId ?? next[0]?.id;
	// The server's folder list, when it sends one, replaces ours: after a restart it may have dropped deleted folders.
	if (folders !== undefined || nextRoot !== root) seenFolders.clear();
	root = nextRoot;
	for (const f of folders ?? []) seenFolders.add(f);
	for (const x of next) seenFolders.add(x.cwd);
	folderButton.hidden = root === undefined;
	const blank = isBlankOnly(next);
	// The host's own groups (setSessionGrouping), when it set any, replace the folders.
	const host = hostGroups(next, loneLabel);
	const groups = host ? [] : groupSessions(blank ? [] : next, root, seenFolders);
	// Display order, for the neighbour to fall back to when the shown session is closed.
	const ordered = host ? (blank ? [] : host.flatMap((g) => g.sessions)) : groups.flatMap((g) => g.sessions);
	const at = ordered.findIndex((x) => x.id === current);
	const fallback = at < 0 ? undefined : (ordered[at + 1] ?? ordered[at - 1])?.id;
	const shown = next.find((x) => x.id === current);
	onShow = shown && { session: shown, fallback };
	displayedIds = ordered.map((x) => x.id);
	// Forget the names of sessions no longer listed (stopping any typing), so one listed again shows its name at once.
	for (const [id, typer] of names) {
		if (next.some((x) => x.id === id)) continue;
		typer.finish();
		names.delete(id);
	}
	let index = 0;
	// Called in display order, so `index` is the session's place in `ordered`.
	const item = (x: SessionSummary) => (host && blank ? blankItem(x) : sessionItem(x, current, index++));
	closeMenu();
	loneHeading = undefined;
	groupCwds = groups.map((g) => g.cwd);
	const reorderable = root !== undefined && groups.length >= 2;
	// The folder whose "+" has focus keeps it across the re-render (after a move, or an update from the server).
	const active = document.activeElement;
	const focusCwd = active instanceof HTMLElement && list.contains(active) && active.classList.contains(s.groupAdd!) ? active.dataset.cwd : undefined;
	// Likewise a host group's action button, found again by its group's key and its id.
	const focusAction = active instanceof HTMLElement && list.contains(active) && active.dataset.action !== undefined ? { group: active.dataset.group, action: active.dataset.action } : undefined;
	// Each folder (or, without a root, the server's one directory, under setSessionGroupLabel's heading) gets a heading with a "+" to start a session there.
	if (host) {
		list.replaceChildren(
			...host.map((g, i) => {
				const li = hostGroupItem(g, i, item);
				if (!g.key) loneHeading = li.querySelector("h3") ?? undefined;
				return li;
			}),
		);
		syncCurrentPick();
		if (focusAction) for (const b of list.querySelectorAll<HTMLElement>("[data-action]")) if (b.dataset.group === focusAction.group && b.dataset.action === focusAction.action) b.focus();
		return;
	}
	list.replaceChildren(
		...groups.map((g) => {
			const li = el("li", s.group);
			const head = li.appendChild(el("div", s.groupHead));
			const label = head.appendChild(el("h3", s.groupLabel));
			setHeading(label, g.label || loneLabel);
			if (!g.label) loneHeading = label;
			if (g.cwd) label.title = g.cwd;
			const add = head.appendChild(el("button", `${ui.ghost} ${s.groupAdd}`));
			add.type = "button";
			add.title = g.label ? `New session in ${g.label}` : "New session";
			add.setAttribute("aria-label", add.title);
			// The hotkey starts a session in the folder of the one on show (else the root): this button's, when it is that folder.
			const here = root === undefined || relativeTo(g.cwd, shown?.cwd ?? root) === "";
			if (here) {
				add.setAttribute("aria-keyshortcuts", KEYS.newShortcut);
				add.title += ` (${KEYS.newShortcut.replace("Control", "Ctrl")})`;
			}
			add.append(icon("plus"));
			add.addEventListener("click", () => newSession(g.cwd));
			if (root !== undefined) head.append(folderMenu(g.cwd, g.label, g.sessions));
			if (reorderable) {
				makeDraggable(li, head, g.cwd);
				add.dataset.cwd = g.cwd;
				add.title += " (drag the heading or press Alt+Up/Down to move)";
				add.addEventListener("keydown", (e) => {
					if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
					e.preventDefault();
					const i = groupCwds.indexOf(g.cwd);
					const order = reordered(g.cwd, e.key === "ArrowUp" ? i - 1 : i + 2);
					if (order) applyOrder(order);
				});
			}
			if (g.sessions.length) li.appendChild(el("ul", s.groupList)).append(...g.sessions.map(item));
			// The lone blank session isn't listed: a placeholder under its folder says where it runs.
			else if (blank && here && shown) li.appendChild(el("ul", s.groupList)).append(blankItem(shown));
			return li;
		}),
	);
	syncCurrentPick();
	if (focusCwd !== undefined) for (const b of list.querySelectorAll<HTMLElement>(`.${s.groupAdd}`)) if (b.dataset.cwd === focusCwd) b.focus();
}

/** Shows the host's links, replacing any shown before: `placement: "top"` ones as menu items at the sidebar's top, the
 *  rest in the row at its foot; a row with none is hidden. */
export function setHostLinks(links: HostLink[]) {
	topLinks.set(links.filter((l) => l?.placement === "top"));
	hostLinks.set(links.filter((l) => l?.placement !== "top"));
}

/** Shows the app's full version (the launcher's, with its commit, or a host's), after the app's name. */
export function setVersion(full: string) {
	versionLabel.textContent = versionText(appName(), version, full);
}

/** Shows the update pill with this label, or hides it when there is none. */
export function setUpdateBadge(label?: string) {
	updatePill.hidden = !label;
	if (label) updatePill.textContent = label;
}
