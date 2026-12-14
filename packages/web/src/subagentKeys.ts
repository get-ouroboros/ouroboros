// Subagent hotkey: Ctrl+/ opens the next subagent in the sidebar list (after the last, back to the main agent), and
// Ctrl+Shift+/ (Ctrl+?) the previous one. Ctrl on every platform: browsers keep no Ctrl+/ of their own. Pure, so it
// can be tested without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** The `aria-keyshortcuts` value for the subagent hotkey. */
export const SUBAGENT_SHORTCUT = "Control+/";

/**
 * Which way a keydown steps through the subagents: 1 (next), -1 (previous), or undefined (not the hotkey). The key
 * comes from `key` (so it follows the layout: on German or French ones "/" is a shifted key, and that still steps
 * forward), else, off Latin layouts, from the physical key US layouts label "/".
 */
export function subagentStep(ev: Keys): 1 | -1 | undefined {
	if (!ev.ctrlKey || ev.metaKey || ev.altKey) return undefined;
	if (ev.key === "/") return 1;
	if (ev.key === "?") return -1;
	if (/^[\x21-\x7e]$/.test(ev.key) || ev.code !== "Slash") return undefined;
	return ev.shiftKey ? -1 : 1;
}
