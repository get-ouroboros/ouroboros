// The terminal panel's hotkeys. Pure, so they can be tested without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">;

/** Cmd+<letter>. ev.key follows the layout (AZERTY, Dvorak); off Latin layouts (Cyrillic, Greek) fall back to the physical key. */
const isCmdKey = (ev: Keys, letter: string) =>
	ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.isComposing && (ev.key.toLowerCase() === letter || (!/^[a-z]$/i.test(ev.key) && ev.code === `Key${letter.toUpperCase()}`));

/** Ctrl+` or Cmd+J (as in VS Code; the browser would otherwise open its downloads): shows or hides the panel. */
export const isToggleKey = (ev: Keys) =>
	(ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && !ev.isComposing && (ev.key === "`" || ev.code === "Backquote")) || isCmdKey(ev, "j");

/** Cmd+K: clears the screen and scrollback. */
export const isClearKey = (ev: Keys) => isCmdKey(ev, "k");

/**
 * Option+Left / Option+Right (Alt elsewhere): the bytes that move the shell's cursor by a word, as Terminal.app and
 * iTerm2 send them. xterm.js 6 sends ESC [1;3D / ESC [1;3C, which neither zsh nor bash binds by default; ESC b and
 * ESC f are backward-word and forward-word in both (and in any readline or emacs-style prompt). Undefined otherwise.
 */
export const wordMoveKey = (ev: Keys): string | undefined => {
	if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.isComposing) return undefined;
	if (ev.key === "ArrowLeft") return "\x1bb";
	if (ev.key === "ArrowRight") return "\x1bf";
	return undefined;
};
