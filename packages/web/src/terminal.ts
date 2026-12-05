// The terminal panel: a shell in the session's working directory, docked below the panes. The shell lives on the
// server (it keeps running while the panel is hidden and across reloads); this is just a view onto it through xterm.

import type { TerminalMessage } from "@zolbooo/ouroboros-protocol";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { flash, isOnline, send } from "./connection.ts";
import { $, el, icon, ui } from "./dom.ts";
import { primaryPane } from "./panes.ts";
import { pref, storageKey } from "./store.ts";
import s from "./terminal.module.css";

const openPref = pref("ouroboros.terminal", "closed", ["open", "closed"]);
const HEIGHT_KEY = storageKey("ouroboros.terminalHeight");
const MIN_HEIGHT = 120;
const DEFAULT_HEIGHT = 280;
/** Largest share of the viewport the panel may take, so the panes (and the composer) stay usable. */
const MAX_SHARE = 0.8;

let panel: HTMLElement;
let host: HTMLElement;
let cwdLabel: HTMLElement;
let toggle: HTMLButtonElement;
let term: Terminal | undefined;
let fit: FitAddon | undefined;
/** The xterm modules load on first open, keeping them out of the page's initial load. */
let loading: Promise<void> | undefined;
let isOpen = false;
/** The shell exited: the next Enter starts a new one. */
let exited = false;
let height = DEFAULT_HEIGHT;

/** The visual viewport: on iOS an on-screen keyboard shrinks it (and the body, keyboard.ts) but not innerHeight. */
const maxHeight = () => Math.max(MIN_HEIGHT, Math.floor((visualViewport?.height ?? innerHeight) * MAX_SHARE));
const clampHeight = (h: number) => Math.min(maxHeight(), Math.max(MIN_HEIGHT, Math.round(h)));

function applyHeight() {
	panel.style.setProperty("--terminal-height", `${clampHeight(height)}px`);
}

/** The panel's colours and font from the page's tokens, read at call time so a scheme change is picked up. */
function theme(): { fontFamily: string; theme: NonNullable<ConstructorParameters<typeof Terminal>[0]>["theme"] } {
	const css = getComputedStyle(document.documentElement);
	const v = (name: string) => css.getPropertyValue(name).trim();
	const clay = v("--clay");
	const hex = /^#([0-9a-f]{6})$/i.exec(clay)?.[1];
	const selection = hex ? `rgba(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4), 16)}, 0.3)` : clay;
	const red = v("--danger");
	const green = v("--ok");
	const yellow = v("--plan");
	const blue = v("--simplifier");
	// ANSI black stays dark and white light in either scheme, whatever the page's text colour is; the terminal's
	// minimumContrastRatio keeps light-on-light (and dark-on-dark) text readable.
	const dark = matchMedia("(prefers-color-scheme: dark)").matches;
	const darkest = dark ? v("--sunken") : v("--text");
	const lightest = dark ? v("--text") : v("--raised");
	return {
		fontFamily: v("--mono"),
		theme: {
			background: v("--sunken"),
			foreground: v("--text"),
			cursor: clay,
			cursorAccent: v("--sunken"),
			selectionBackground: selection,
			black: darkest,
			red,
			green,
			yellow,
			blue,
			magenta: clay,
			cyan: blue,
			white: dark ? v("--text-soft") : "#dedcd1",
			brightBlack: v("--muted"),
			brightRed: red,
			brightGreen: green,
			brightYellow: yellow,
			brightBlue: blue,
			brightMagenta: clay,
			brightCyan: blue,
			brightWhite: lightest,
		},
	};
}

function sendSize() {
	if (term && isOnline()) send({ type: "termResize", cols: term.cols, rows: term.rows });
}

/** Creates the xterm instance (once) inside the panel. */
function ensureTerm(): Promise<void> {
	loading ??= (async () => {
		const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css")]);
		const t = theme();
		const x = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 5000, minimumContrastRatio: 4.5, fontFamily: t.fontFamily, theme: t.theme, allowProposedApi: false });
		const f = new FitAddon();
		x.loadAddon(f);
		x.open(host);
		// Ctrl+` toggles the panel (see initTerminal); keep it from reaching the shell as a NUL byte.
		x.attachCustomKeyEventHandler((ev) => !isToggleKey(ev));
		x.onData((data) => {
			if (exited) {
				// Enter after the shell ended starts a new one; anything else is ignored.
				if (data.includes("\r")) attach();
				return;
			}
			if (isOnline()) send({ type: "termInput", data });
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		x.onResize(() => {
			clearTimeout(timer);
			timer = setTimeout(sendSize, 100);
		});
		term = x;
		fit = f;
		new ResizeObserver(() => {
			if (isOpen) f.fit();
		}).observe(host);
		matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
			const n = theme();
			x.options.theme = n.theme;
		});
	})();
	// A failed load (e.g. the server restarting) is retried on the next open.
	loading.catch(() => (loading = undefined));
	return loading;
}

/** Asks the server to attach this client to the shell (starting one if needed), sized to the fitted panel. */
function attach() {
	if (!term || !fit || !isOpen || !isOnline()) return;
	fit.fit();
	exited = false;
	send({ type: "termOpen", cols: term.cols, rows: term.rows });
}

async function setOpen(open: boolean, focus = true) {
	if (open === isOpen) return;
	isOpen = open;
	panel.hidden = !open;
	toggle.setAttribute("aria-expanded", String(open));
	openPref.set(open ? "open" : "closed");
	if (!open) {
		if (isOnline()) send({ type: "termDetach" });
		// Focus left with the hidden panel; hand it back to the composer.
		if (focus) primaryPane()?.input.focus();
		return;
	}
	applyHeight();
	try {
		await ensureTerm();
	} catch {
		flash("Couldn't load the terminal; try again.");
		if (isOpen) await setOpen(false, false);
		return;
	}
	// Closed again while the modules loaded.
	if (!isOpen) return;
	attach();
	if (focus) term!.focus();
}

const isToggleKey = (ev: KeyboardEvent) => ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && (ev.key === "`" || ev.code === "Backquote");

/** Drag the top edge to resize; arrow keys on the focused handle too. */
function initResize(handle: HTMLElement) {
	handle.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0) return;
		ev.preventDefault();
		handle.setPointerCapture(ev.pointerId);
		const startY = ev.clientY;
		const startH = panel.getBoundingClientRect().height;
		handle.classList.add(s.dragging!);
		const move = (e: PointerEvent) => {
			height = clampHeight(startH + startY - e.clientY);
			applyHeight();
		};
		const end = () => {
			handle.classList.remove(s.dragging!);
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", end);
			handle.removeEventListener("pointercancel", end);
			localStorage.setItem(HEIGHT_KEY, String(height));
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", end);
		handle.addEventListener("pointercancel", end);
	});
	handle.addEventListener("keydown", (ev) => {
		if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
		ev.preventDefault();
		height = clampHeight(panel.getBoundingClientRect().height + (ev.key === "ArrowUp" ? 24 : -24));
		applyHeight();
		localStorage.setItem(HEIGHT_KEY, String(height));
	});
	// A smaller window can leave the stored height too tall.
	addEventListener("resize", () => {
		if (isOpen) applyHeight();
	});
}

/** Builds the panel and the header button; restores the last open/closed state. */
export function initTerminal() {
	const stored = Number(localStorage.getItem(HEIGHT_KEY));
	if (Number.isFinite(stored) && stored > 0) height = stored;

	panel = el("section", s.panel);
	panel.id = "terminal";
	panel.setAttribute("aria-label", "Terminal");
	panel.hidden = true;

	const handle = el("div", s.handle);
	handle.setAttribute("role", "separator");
	handle.setAttribute("aria-orientation", "horizontal");
	handle.setAttribute("aria-label", "Resize terminal");
	handle.tabIndex = 0;
	initResize(handle);

	const head = el("div", s.head);
	cwdLabel = el("span", s.cwd);
	const restart = el("button", `${ui.ghost} ${s.action}`);
	restart.type = "button";
	restart.title = "Restart the shell";
	restart.setAttribute("aria-label", "Restart the shell");
	restart.append(icon("loop"));
	restart.addEventListener("click", () => {
		if (!isOnline()) return;
		send({ type: "termKill" });
		attach();
		term?.focus();
	});
	const close = el("button", `${ui.ghost} ${s.action}`);
	close.type = "button";
	close.title = "Hide the terminal (the shell keeps running)";
	close.setAttribute("aria-label", "Hide the terminal");
	close.append(icon("cross"));
	close.addEventListener("click", () => void setOpen(false));
	head.append(el("span", s.label, "Terminal"), cwdLabel, restart, close);

	host = el("div", s.host);
	panel.append(handle, head, host);
	document.body.append(panel);

	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.title = "Terminal (Ctrl+`)";
	toggle.setAttribute("aria-controls", "terminal");
	toggle.setAttribute("aria-expanded", "false");
	toggle.append(icon({ d: "M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 10h2.5" }), el("span", null, "Terminal"));
	toggle.addEventListener("click", () => void setOpen(!isOpen));
	$("top").append(toggle);

	// Capture phase, so it works from inside the terminal too (xterm would otherwise take the key).
	document.addEventListener(
		"keydown",
		(ev) => {
			if (!isToggleKey(ev) || ev.isComposing || document.querySelector("dialog[open]")) return;
			ev.preventDefault();
			ev.stopPropagation();
			void setOpen(!isOpen);
		},
		true,
	);

	if (openPref.get() === "open") void setOpen(true, false);
}

/** Shows the session's working directory in the panel header. */
export function syncTerminalCwd(cwd: string) {
	cwdLabel.textContent = cwd;
	cwdLabel.title = cwd;
}

/** The socket (re)connected: attach again, which replays the scrollback. */
export function terminalConnected() {
	attach();
}

/** Routes a termData / termExit message to the terminal. */
export function handleTerminalMessage(m: TerminalMessage) {
	if (!term) return;
	if (m.type === "termData") {
		// A fresh attach (also after a restart, whose kill reports the old shell's exit just before this), or a new
		// shell another client started after the exit: clear the exit notice and take input again.
		if (m.reset || exited) {
			term.reset();
			exited = false;
		}
		term.write(m.data);
		return;
	}
	exited = true;
	term.write("\r\n\x1b[2m[Process exited — press Enter to restart]\x1b[0m\r\n");
}
