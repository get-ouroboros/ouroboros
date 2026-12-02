// Header view controls: which pane(s) show (Builder | Simplifier | Split) and whether tool details are expandable.

import { $, ui } from "./dom.ts";
import s from "./layout.module.css";
import { pref, ROLES, store } from "./store.ts";

const MODES = ["builder", "simplifier", "split"] as const;
type Mode = (typeof MODES)[number];
const modePref = pref<Mode>("viewMode", "builder", MODES);
const toolPref = pref("toolDetails", "on", ["on", "off"]);

function setMode(mode: Mode) {
	modePref.set(mode);
	document.body.dataset.mode = mode;
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
}

function setToolDetails(on: boolean) {
	toolPref.set(on ? "on" : "off");
	document.body.classList.toggle("no-tool-details", !on);
	$("tool-details").setAttribute("aria-pressed", String(on));
}

export function initLayout() {
	$("top").className = s.top;
	$("modes").className = `${s.seg} ${s.modes}`;
	for (const dot of $("modes").querySelectorAll(".role-dot")) dot.className = s.roleDot;
	$("flash").className = s.flash;
	$("conn").className = s.conn;
	$("cwd").className = `${ui.mono} ${s.cwd}`;
	$("tool-details").className = `${ui.ghost} ${ui.toggle}`;
	for (const b of document.querySelectorAll<HTMLButtonElement>("#modes button")) b.addEventListener("click", () => setMode(b.dataset.mode as Mode));
	setMode(modePref.get());
	$("tool-details").addEventListener("click", () => setToolDetails(document.body.classList.contains("no-tool-details")));
	setToolDetails(toolPref.get() === "on");
}

/** Split mode gives a working agent the larger share; mode buttons get an activity dot. */
export function renderLayout() {
	const roles = store.state?.roles;
	const working = ROLES.filter((r) => roles?.[r].turn != null);
	$("panes").dataset.focus = working.length === 1 ? working[0]! : "";
	for (const r of ROLES) document.querySelector(`#modes [data-mode="${r}"]`)!.classList.toggle(s.busy, working.includes(r));
}
