// Left sidebar: the sessions this server runs (all in one working directory). Click one to switch to it.
// Under the session on show it lists the latest turn's subagents of each agent (see transcript.ts).
// On wide screens it can be collapsed (remembered per browser); on narrow ones it is a drawer.

import type { Role, SessionSummary } from "@zolbooo/ouroboros-protocol";
import { send, sessionId, switchSession } from "./connection.ts";
import { $, el, icon, ui } from "./dom.ts";
import s from "./sidebar.module.css";
import { paneRoles, pref, primaryRole, roleLabel } from "./store.ts";

let list: HTMLUListElement;
let nav: HTMLElement;
let toggle: HTMLButtonElement;
let badge: HTMLElement;
const collapsedPref = pref("sidebar", "open", ["open", "collapsed"]);
const narrow = matchMedia("(max-width: 640px)");
/** The open session menu (at most one), with its trigger. */
let openMenu: { trigger: HTMLButtonElement; menu: HTMLElement } | null = null;

function closeMenu(refocus = false) {
	if (!openMenu) return;
	openMenu.menu.hidden = true;
	openMenu.trigger.setAttribute("aria-expanded", "false");
	if (refocus) openMenu.trigger.focus();
	openMenu = null;
}

/**
 * The row's "⋯" button and its dropdown: Copy session ID, and Close session when `canClose`. Closing the session
 * on show moves to `fallback` (a neighbouring session).
 */
function sessionMenu(session: SessionSummary, name: string, canClose: boolean, fallback?: string): HTMLElement {
	const wrap = el("div", s.menuWrap);
	const trigger = wrap.appendChild(el("button", `${ui.ghost} ${s.rowAction}`));
	trigger.type = "button";
	trigger.title = "More";
	trigger.setAttribute("aria-label", `More actions for ${name}`);
	trigger.setAttribute("aria-haspopup", "menu");
	trigger.setAttribute("aria-expanded", "false");
	trigger.append(icon("more"));
	const menu = wrap.appendChild(el("div", s.menu));
	menu.setAttribute("role", "menu");
	menu.hidden = true;
	const copy = menu.appendChild(el("button", s.menuItem));
	copy.type = "button";
	copy.setAttribute("role", "menuitem");
	copy.append(icon("copy"), el("span", null, "Copy session ID"));
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(session.id).then(
			() => {
				copy.replaceChildren(icon("check"), el("span", null, "Copied"));
				setTimeout(() => closeMenu(true), 600);
			},
			() => closeMenu(true),
		);
	});
	trigger.addEventListener("click", () => {
		const wasOpen = openMenu?.menu === menu;
		closeMenu();
		if (wasOpen) return;
		menu.hidden = false;
		trigger.setAttribute("aria-expanded", "true");
		openMenu = { trigger, menu };
		copy.focus();
	});
	if (canClose) {
		const close = menu.appendChild(el("button", s.menuItem));
		close.type = "button";
		close.setAttribute("role", "menuitem");
		close.append(icon("cross"), el("span", null, "Close session"));
		close.addEventListener("click", () => {
			closeMenu();
			if (session.busy && !confirm("This session is working. Stop and close it?")) return;
			send({ type: "closeSession", id: session.id });
			if (fallback) switchSession(fallback);
		});
	}
	menu.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		e.stopPropagation();
		closeMenu(true);
	});
	return wrap;
}

/** The current session's subagents, kept across re-renders of the session list. */
const agents = el("div", s.agents);
const roleSlots: Partial<Record<Role, HTMLElement>> = {};
const running: Partial<Record<Role, number>> = {};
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

export function initSidebar() {
	nav = $("sessions");
	nav.className = s.sidebar;
	if (collapsedPref.get() === "collapsed") nav.classList.add(s.collapsed!);
	const newButton = el("button", s.new, "New session");
	newButton.type = "button";
	newButton.title = "Start another session in the same working directory";
	newButton.addEventListener("click", () => send({ type: "newSession" }));
	list = el("ul", s.list);
	nav.append(newButton, list);
	document.addEventListener("pointerdown", (e) => {
		if (openMenu && !openMenu.menu.parentElement!.contains(e.target as Node)) closeMenu();
	});

	// Always in the header: collapses/expands the sidebar on wide screens, opens/closes the drawer on narrow ones.
	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.setAttribute("aria-controls", "sessions");
	toggle.append(icon("sidebar"), el("span", null, "Sessions"));
	badge = toggle.appendChild(el("span", s.badge));
	badge.hidden = true;
	toggle.addEventListener("click", () => setShown(!isShown()));
	$("top").prepend(toggle);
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

/** How many of a role's listed subagents are running, for the badge on the header button. */
export function setRunningAgents(role: Role, n: number) {
	running[role] = n;
	const total = Object.values(running).reduce((sum: number, x) => sum + (x ?? 0), 0);
	badge.hidden = total === 0;
	badge.textContent = String(total);
	toggle.setAttribute("aria-label", total ? `Sessions (${total} subagent${total === 1 ? "" : "s"} running)` : "Sessions");
}

export function renderSessions(next: SessionSummary[]) {
	// The session on show was closed elsewhere: move to the first one.
	if (sessionId && next.length && !next.some((x) => x.id === sessionId)) return switchSession(next[0]!.id);
	// The session shown: the one in the URL (known to be listed by now), else the server's default (the first).
	const current = sessionId ?? next[0]?.id;
	closeMenu();
	list.replaceChildren(
		...next.map((x, i) => {
			const li = el("li", s.item);
			const row = li.appendChild(el("div", s.row));
			const name = x.title ?? x.lastTask?.trim().split("\n", 1)[0] ?? "New session";
			const pick = el("button", s.pick);
			pick.type = "button";
			pick.title = name;
			if (x.id === current) pick.setAttribute("aria-current", "true");
			const dot = el("span", `${s.dot}${x.busy ? ` ${s.busy}` : ""}`);
			dot.setAttribute("aria-hidden", "true");
			if (x.busy && x.busyPrimary === false) dot.dataset.secondary = "";
			pick.append(dot, el("span", s.name, name));
			if (x.busy) pick.append(el("span", s.srOnly, " (working)"));
			// Re-clicking the current session folds or unfolds its subagent list.
			pick.addEventListener("click", () => {
				agents.hidden = x.id === current ? !agents.hidden : false;
				syncCurrentPick();
				if (x.id !== current) switchSession(x.id);
			});
			row.append(pick, sessionMenu(x, name, next.length > 1, x.id === current ? (next[i + 1] ?? next[i - 1])?.id : undefined));
			if (x.id === current) li.append(agents);
			return li;
		}),
	);
	syncCurrentPick();
}
