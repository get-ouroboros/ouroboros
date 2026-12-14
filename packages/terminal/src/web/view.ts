// A transport-agnostic xterm view: the terminal's look (theme, font, contrast), fitting and key handling, with nothing about where the bytes
// come from. The server-shell panel (terminal.ts) is built on it; an app whose terminals attach to something else (a PTY in an in-browser VM
// worker, say) can use it directly. Import it lazily (`await import(".../web/view")`): it pulls in all of xterm and its stylesheet. Importing
// it registers nothing; every listener belongs to a view and goes away with `dispose()`.
//
// CSP: xterm creates `<style>` elements at run time, so a page's `style-src` needs 'unsafe-inline'. The bundle has no eval / new Function.
//
// xterm puts the `.xterm` class on its element inside the container. The page's own shortcuts (packages/web/src/sidebar.ts) rely on
// `document.activeElement?.closest(".xterm")` to leave keys to a focused terminal, so don't rename or strip it.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { isClearKey, wordMoveKey } from "./terminalKeys.ts";

export interface TerminalViewOptions {
	/** xterm's onData: typed input, pastes, and xterm's own replies to queries from the program. */
	onData?: (data: string) => void;
	/** xterm's onBinary (e.g. some mouse reports): a string of bytes, one per char code. */
	onBinary?: (data: string) => void;
	/** The grid size changed (after a fit, or a `terminal.resize`). */
	onResize?: (size: { cols: number; rows: number }) => void;
	/** Keys left to the page: xterm ignores them (its custom key handler returns false), so the page's own shortcuts get them. */
	passKey?: (ev: KeyboardEvent) => boolean;
	/** Font size in px. Default 13. */
	fontSize?: number;
	/** Lines kept above the screen. Default 5000. */
	scrollback?: number;
	/** Default true. */
	cursorBlink?: boolean;
	/** xterm's disableStdin: nothing typed is sent. Default false. */
	readOnly?: boolean;
	/** Gate for the automatic fit when the container resizes (e.g. false while hidden). Default: always. */
	shouldFit?: () => boolean;
}

export interface TerminalView {
	/** The xterm instance, for what the view doesn't wrap (buffer, modes, reset, paste, input, events). */
	readonly terminal: Terminal;
	/** The container it was mounted in. */
	readonly element: HTMLElement;
	readonly cols: number;
	readonly rows: number;
	/** Writes program output; `callback` runs once xterm has parsed it (writes are asynchronous). */
	write(data: string | Uint8Array, callback?: () => void): void;
	/** Fits the grid to the container now; a no-op while the container has no size (or no resolved px size) and after dispose. */
	resize(): void;
	focus(): void;
	/** Clears the screen and scrollback, keeping the prompt line (what Cmd+K does); a no-op after dispose. */
	clear(): void;
	/** xterm's reset (a blank terminal for another program's output), with the cursor shown again: xterm's own keeps a
	 *  program's CSI ?25l, so a shell after one that hid it would have none. A no-op after dispose. */
	reset(): void;
	/** Disposes xterm, stops watching the container and the colour scheme. Idempotent; leaves the container free of xterm's DOM. */
	dispose(): void;
}

/** The terminal's colours and font from the page's tokens, read at call time so a scheme change is picked up. */
export function terminalTheme(): { fontFamily: string; theme: ITheme } {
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

/** A computed length that is a positive px value (not "0px", "auto" or an unresolved "100%"). */
const px = (v: string) => v.endsWith("px") && Number.parseFloat(v) > 0;

/** Mounts a terminal in `container`. Several views on one page are independent: all state is per view. */
export function createTerminalView(container: HTMLElement, options: TerminalViewOptions = {}): TerminalView {
	const { onData, onBinary, onResize, passKey, fontSize = 13, scrollback = 5000, cursorBlink = true, readOnly = false, shouldFit } = options;
	const t = terminalTheme();
	const x = new Terminal({ cursorBlink, fontSize, scrollback, minimumContrastRatio: 4.5, fontFamily: t.fontFamily, theme: t.theme, allowProposedApi: false, disableStdin: readOnly });
	const f = new FitAddon();
	x.loadAddon(f);
	x.open(container);
	// xterm draws no cursor until the terminal is first focused or typed into, so a view shown without focus (the panel
	// restored open after a reload, attached to a running shell) had none. Switching to the normal screen, already active,
	// changes nothing else but marks the cursor shown; reset() keeps that, and a program can still hide it (CSI ?25l).
	x.write("\x1b[?47l");
	x.attachCustomKeyEventHandler((ev) => {
		// Keys the page wants for itself (e.g. a shortcut that toggles the panel) never reach the program.
		if (passKey?.(ev)) return false;
		// Cmd+K clears the screen and scrollback as in Terminal.app and VS Code, keeping the prompt line; the browser
		// would otherwise take it (Firefox focuses its search bar). Local to this view: the program isn't told, and
		// whatever the host keeps (a server's scrollback, replayed on reopen) keeps it. Not in a full-screen program
		// (vim, less): that would wipe its screen behind its back. clear() fires onScroll, which hosts may listen to.
		if (isClearKey(ev)) {
			ev.preventDefault();
			if (ev.type === "keydown" && x.buffer.active.type === "normal") clear();
			return false;
		}
		// Option+Left/Right move the shell's cursor by a word (see wordMoveKey). In a full-screen program (vim, less)
		// xterm's own ESC [1;3D / ESC [1;3C goes through, which those programs read as Alt+arrow.
		const word = wordMoveKey(ev);
		if (word !== undefined && x.buffer.active.type === "normal") {
			ev.preventDefault();
			// Sent as user input so it takes the onData path (a host's replay gate, local echo).
			if (ev.type === "keydown") x.input(word, true);
			return false;
		}
		return true;
	});
	if (onData) x.onData(onData);
	if (onBinary) x.onBinary(onBinary);
	if (onResize) x.onResize(({ cols, rows }) => onResize({ cols, rows }));
	let disposed = false;
	// The fit addon floors at 2x1 and parses the container's computed width/height as px: a collapsed container, or an
	// unresolved one ("auto", "100%" under a display:none ancestor), would shrink the grid and tell the program so.
	const fit = () => {
		if (disposed) return;
		const cs = getComputedStyle(container);
		if (px(cs.width) && px(cs.height)) f.fit();
	};
	const clear = () => {
		if (disposed) return;
		x.clearSelection();
		x.clear();
		// Scrolled up before the clear, xterm would otherwise stop following new output.
		x.scrollToBottom();
	};
	const observer = new ResizeObserver((entries) => {
		// A px-sized container inside a display:none ancestor reports a 0x0 box but keeps its computed size.
		if (entries.some((e) => !e.contentRect.width || !e.contentRect.height)) return;
		if (shouldFit?.() ?? true) fit();
	});
	observer.observe(container);
	const scheme = matchMedia("(prefers-color-scheme: dark)");
	const onScheme = () => {
		x.options.theme = terminalTheme().theme;
	};
	scheme.addEventListener("change", onScheme);

	return {
		terminal: x,
		element: container,
		get cols() {
			return x.cols;
		},
		get rows() {
			return x.rows;
		},
		write: (data, callback) => x.write(data, callback),
		resize: fit,
		focus: () => x.focus(),
		clear,
		reset: () => {
			if (disposed) return;
			x.reset();
			// Queued like any write, so output written after the reset may still hide it.
			x.write("\x1b[?25h");
		},
		dispose: () => {
			if (disposed) return;
			disposed = true;
			observer.disconnect();
			scheme.removeEventListener("change", onScheme);
			x.dispose();
		},
	};
}
