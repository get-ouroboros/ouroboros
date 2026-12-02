// Header view controls: which pane(s) show (one role's, or Split), built from the session's panes.

import type { Role } from "@zolbooo/ouroboros-protocol";
import { $, el, ui } from "./dom.ts";
import s from "./layout.module.css";
import { panes } from "./panes.ts";
import { paneRoles, pref, primaryRole, roleLabel, store } from "./store.ts";

/** A role id, or "split" for every pane side by side. */
type Mode = string;
const modePref = () => pref<Mode>("viewMode", "split", ["split", ...paneRoles()]);
/** The roles the mode buttons were built for, joined; rebuilt when they change. */
let builtFor: string | undefined;
const hideWired = new WeakSet<HTMLElement>();

function setMode(mode: Mode, save = true) {
	delete document.body.dataset.hiding;
	for (const p of Object.values(panes)) delete p.root.dataset.hiding;
	if (save) modePref().set(mode);
	document.body.dataset.mode = mode;
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
	for (const [role, p] of Object.entries(panes)) p.root.toggleAttribute("data-shown", mode === "split" || mode === role);
}

export function initLayout() {
	$("top").className = s.top;
	$("modes").className = `${s.seg} ${s.modes}`;
	$("flash").className = s.flash;
	$("conn").className = s.conn;
	$("cwd").className = `${ui.mono} ${s.cwd}`;
	// Nothing pane-shaped until the first state: the buttons come with the panes.
	$("modes").hidden = true;
}

/** One button per pane plus Split; the role buttons carry a dot in the role's colour. */
function buildModes(roles: Role[]) {
	const primary = roles[0];
	const button = (mode: Mode, role?: Role) => {
		const b = el("button");
		b.type = "button";
		b.dataset.mode = mode;
		if (role) {
			b.dataset.role = role;
			b.toggleAttribute("data-primary", role === primary);
			const dot = b.appendChild(el("span", s.roleDot));
			dot.setAttribute("aria-hidden", "true");
		}
		b.append(document.createTextNode(role ? roleLabel(role) : "Split"));
		b.addEventListener("click", () => setMode(mode));
		return b;
	};
	$("modes").replaceChildren(...roles.map((r) => button(r, r)), button("split"));
}

function finishHide() {
	const primary = primaryRole();
	if (document.body.dataset.hiding != null && primary) setMode(primary);
}

/** Hide (a non-primary pane, split view): collapse it with the flex-grow transition, then drop to the primary's view. */
function wireHide(pane: HTMLElement) {
	if (hideWired.has(pane)) return;
	hideWired.add(pane);
	const hide = pane.querySelector<HTMLButtonElement>("[data-hide-pane]");
	if (!hide) return;
	pane.addEventListener("transitionend", (e) => e.target === pane && e.propertyName === "flex-grow" && finishHide());
	hide.addEventListener("click", () => {
		if (document.body.dataset.hiding != null) return;
		document.body.dataset.hiding = "";
		pane.dataset.hiding = "";
		setTimeout(finishHide, 700);
	});
}

/** Split mode gives a working agent the larger share; mode buttons get an activity dot. */
export function renderLayout() {
	const roles = paneRoles();
	const key = roles.join("\n");
	if (key !== builtFor) {
		builtFor = key;
		buildModes(roles);
		for (const r of roles) if (panes[r]) wireHide(panes[r].root);
	}
	const state = store.state?.roles;
	const working = roles.filter((r) => state?.[r]?.turn != null);
	$("panes").dataset.focus = working.length === 1 ? (working[0] === roles[0] ? "primary" : "other") : "";
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes [data-role]")) {
		const r = b.dataset.role!;
		b.classList.toggle(s.busy, working.includes(r));
		const text = [...b.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
		if (text) text.textContent = roleLabel(r);
	}
	renderModes(roles);
}

/** With a single pane (or none yet) there is no view choice at all; otherwise the saved mode applies. */
function renderModes(roles: Role[]) {
	const single = roles.length < 2;
	$("modes").hidden = single;
	if (!roles.length) return;
	if (single) {
		if (document.body.dataset.mode !== roles[0]) setMode(roles[0]!, false);
	} else if (document.body.dataset.hiding == null) {
		const mode = modePref().get();
		if (document.body.dataset.mode !== mode || Object.values(panes).some((p) => p.root.hasAttribute("data-shown") !== (mode === "split" || p.role === mode))) setMode(mode, false);
	}
}
