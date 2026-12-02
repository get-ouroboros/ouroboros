// Header view controls: which pane(s) show (Builder | Simplifier | Split).

import { $, ui } from "./dom.ts";
import s from "./layout.module.css";
import { pref, roleLabel, ROLES, store } from "./store.ts";

const MODES = ["builder", "simplifier", "split"] as const;
type Mode = (typeof MODES)[number];
const modePref = pref<Mode>("viewMode", "split", MODES);

function setMode(mode: Mode) {
	delete document.body.dataset.hiding;
	modePref.set(mode);
	document.body.dataset.mode = mode;
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
}

export function initLayout() {
	$("top").className = s.top;
	$("modes").className = `${s.seg} ${s.modes}`;
	for (const dot of $("modes").querySelectorAll(".role-dot")) dot.className = s.roleDot;
	$("flash").className = s.flash;
	$("conn").className = s.conn;
	$("cwd").className = `${ui.mono} ${s.cwd}`;
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes button")) b.addEventListener("click", () => setMode(b.dataset.mode as Mode));
	setMode(modePref.get());
	// Hide (simplifier pane, split view): collapse it with the flex-grow transition, then drop to builder view.
	const hide = document.querySelector<HTMLButtonElement>('[data-role="simplifier"] [data-hide-pane]')!;
	const pane = hide.closest<HTMLElement>("[data-role]")!;
	const finishHide = () => document.body.dataset.hiding != null && setMode("builder");
	pane.addEventListener("transitionend", (e) => e.target === pane && e.propertyName === "flex-grow" && finishHide());
	hide.addEventListener("click", () => {
		if (document.body.dataset.hiding != null) return;
		document.body.dataset.hiding = "";
		setTimeout(finishHide, 700);
	});
}

/** Split mode gives a working agent the larger share; mode buttons get an activity dot. */
export function renderLayout() {
	const roles = store.state?.roles;
	const working = ROLES.filter((r) => roles?.[r]?.turn != null);
	$("panes").dataset.focus = working.length === 1 ? working[0]! : "";
	for (const r of ROLES) document.querySelector(`#modes [data-mode="${r}"]`)!.classList.toggle(s.busy, working.includes(r));
	renderModes();
}

/** Mode buttons follow the session's roles: their labels, and with a single pane no view choice at all. */
function renderModes() {
	const roles = store.state?.roles;
	if (!roles) return;
	for (const r of ROLES) {
		const b = document.querySelector<HTMLButtonElement>(`#modes [data-mode="${r}"]`)!;
		const text = [...b.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
		if (text) text.textContent = roleLabel(r);
	}
	const single = ROLES.filter((r) => roles[r]).length < 2;
	$("modes").hidden = single;
	if (single && document.body.dataset.mode !== "builder") document.body.dataset.mode = "builder";
	else if (!single && document.body.dataset.mode !== modePref.get() && document.body.dataset.hiding == null) setMode(modePref.get());
}
