// Left sidebar: the sessions this server runs (all in one working directory). Click one to switch to it.
// Under the session on show it lists the latest turn's subagents of each agent (see transcript.ts).
// On wide screens it can be collapsed (remembered per browser); on narrow ones it is a drawer.

import type { Role, SessionSummary } from "../../src/types.ts";
import { send, sessionId, switchSession } from "./connection.ts";
import { $, cap, el, icon, ui } from "./dom.ts";
import s from "./sidebar.module.css";
import { pref, ROLES } from "./store.ts";

let list: HTMLUListElement;
let nav: HTMLElement;
let toggle: HTMLButtonElement;
let badge: HTMLElement;
const collapsedPref = pref("sidebar", "open", ["open", "collapsed"]);
const narrow = matchMedia("(max-width: 640px)");

/** The current session's subagents, kept across re-renders of the session list. */
const agents = el("div", s.agents);
const roleSlots = {} as Record<Role, HTMLElement>;
const running = {} as Record<Role, number>;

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
	const head = el("div", s.head);
	const newButton = el("button", s.new, "New session");
	newButton.type = "button";
	newButton.title = "Start another session in the same working directory";
	newButton.addEventListener("click", () => send({ type: "newSession" }));
	const collapse = el("button", `${ui.ghost} ${s.collapse}`);
	collapse.type = "button";
	collapse.title = "Hide sessions";
	collapse.setAttribute("aria-label", "Hide sessions");
	collapse.setAttribute("aria-controls", "sessions");
	collapse.append(icon("sidebar"));
	collapse.addEventListener("click", () => {
		setShown(false);
		toggle.focus();
	});
	head.append(newButton, collapse);
	list = el("ul", s.list);
	nav.append(head, list);
	for (const r of ROLES) {
		running[r] = 0;
		const slot = el("section", s.roleAgents);
		slot.dataset.role = r;
		slot.hidden = true;
		roleSlots[r] = slot;
		agents.append(slot);
	}

	// Shown in the header when the sidebar is hidden (collapsed, or a closed drawer on narrow screens).
	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.setAttribute("aria-controls", "sessions");
	toggle.append(icon("sidebar"), el("span", null, "Sessions"));
	badge = toggle.appendChild(el("span", s.badge));
	badge.hidden = true;
	toggle.addEventListener("click", () => setShown(!isShown()));
	$("top").prepend(toggle);
	nav.addEventListener("click", (e) => {
		// Picking a session or a subagent closes the drawer.
		if (narrow.matches && (e.target as HTMLElement).closest(`.${s.pick}, .${s.agents} button`)) setShown(false);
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
	const slot = roleSlots[role];
	slot.replaceChildren();
	if (content) slot.append(el("h3", s.roleLabel, cap(role)), content);
	slot.hidden = !content;
	const shown = ROLES.filter((r) => !roleSlots[r].hidden);
	agents.dataset.both = String(shown.length > 1);
}

/** How many of a role's listed subagents are running, for the badge on the header button. */
export function setRunningAgents(role: Role, n: number) {
	running[role] = n;
	const total = ROLES.reduce((a, r) => a + running[r], 0);
	badge.hidden = total === 0;
	badge.textContent = String(total);
	toggle.setAttribute("aria-label", total ? `Sessions (${total} subagent${total === 1 ? "" : "s"} running)` : "Sessions");
}

export function renderSessions(next: SessionSummary[]) {
	// The session on show was closed elsewhere: move to the first one.
	if (sessionId && next.length && !next.some((x) => x.id === sessionId)) return switchSession(next[0]!.id);
	// The session shown: the one in the URL (known to be listed by now), else the server's default (the first).
	const current = sessionId ?? next[0]?.id;
	list.replaceChildren(
		...next.map((x) => {
			const li = el("li", s.item);
			const row = li.appendChild(el("div", s.row));
			const name = x.title ?? x.lastTask?.trim().split("\n", 1)[0] ?? "New session";
			const pick = el("button", s.pick);
			pick.type = "button";
			pick.title = name;
			if (x.id === current) pick.setAttribute("aria-current", "true");
			const dot = el("span", `${s.dot}${x.busy ? ` ${s.busy}` : ""}`);
			dot.setAttribute("aria-hidden", "true");
			pick.append(dot, el("span", s.name, name));
			if (x.busy) pick.append(el("span", s.srOnly, " (working)"));
			pick.addEventListener("click", () => switchSession(x.id));
			row.append(pick);
			if (x.id !== current && next.length > 1) {
				const close = el("button", `${ui.ghost} ${s.close}`);
				close.type = "button";
				close.title = "Close this session";
				close.setAttribute("aria-label", `Close ${name}`);
				close.append(icon("cross"));
				close.addEventListener("click", () => {
					if (!x.busy || confirm("This session is working. Stop and close it?")) send({ type: "closeSession", id: x.id });
				});
				row.append(close);
			}
			if (x.id === current) li.append(agents);
			return li;
		}),
	);
}
