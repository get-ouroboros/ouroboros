// Session hotkeys: modifier+1..9 switches to the Nth listed session, holding the modifier shows the numbers, and
// modifier+N starts a new session.
// The modifier depends on the platform: Ctrl on the Mac, Alt on Windows, Ctrl+Alt elsewhere (Linux). Pure, so it
// can be tested without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat">;

/**
 * What a keydown does: "reveal" (the modifier just completed: show the numbers soon), "keep" (the modifier repeating:
 * leave them as they are), "new" (modifier+N: start a session), "hide" (any other key), or a listed session's hotkey,
 * with whether to switch to it (not when it is the session on show).
 */
export type KeyDown = "reveal" | "keep" | "hide" | "new" | { id: string; switch: boolean };

/** The session hotkeys on a platform (`navigator.platform`). */
export function sessionKeys(platform: string) {
	const mac = /Mac|iPhone|iPad/.test(platform);
	const ctrl = !platform.startsWith("Win");
	const alt = !mac;
	const prefix = [ctrl && "Control", alt && "Alt"].filter(Boolean).join("+");
	const isMod = (key: string) => (ctrl && key === "Control") || (alt && key === "Alt");
	// Exactly the hotkey's modifiers held. A modifier's own keydown may not report itself as held yet.
	const holds = (ev: Keys) => (ev.ctrlKey || ev.key === "Control") === ctrl && (ev.altKey || ev.key === "Alt") === alt && !ev.metaKey && !ev.shiftKey;
	/**
	 * The 0-based list position a hotkey picks. The digit comes from `key` (top row, or the numpad with NumLock on),
	 * else from a top-row `code` (layouts such as AZERTY, whose unshifted top row is not digits). Not a numpad `code`
	 * alone: with NumLock off those keys are arrows, Home, End and Page Up/Down. With Alt alone (Windows) not the
	 * numpad at all: Alt+numpad digits type characters by code.
	 */
	const index = (ev: Keys) => {
		if (isMod(ev.key) || !holds(ev) || (alt && !ctrl && ev.code.startsWith("Numpad"))) return undefined;
		const digit = /^[1-9]$/.test(ev.key) ? ev.key : /^Digit([1-9])$/.exec(ev.code)?.[1];
		return digit ? Number(digit) - 1 : undefined;
	};
	/**
	 * Whether a keydown is the new-session hotkey: the modifier and N. The letter comes from `key` (so it follows the
	 * layout: AZERTY, Dvorak), else, off Latin layouts (Cyrillic, Greek), from the physical key.
	 */
	const isNew = (ev: Keys) => holds(ev) && (ev.key.toLowerCase() === "n" || (!/^[a-z]$/i.test(ev.key) && ev.code === "KeyN"));
	return {
		/** The `aria-keyshortcuts` value for the session at a 0-based list position, e.g. "Control+Alt+1". */
		shortcut: (at: number) => `${prefix}+${at + 1}`,
		/** The `aria-keyshortcuts` value for starting a new session, e.g. "Control+N". */
		newShortcut: `${prefix}+N`,
		/** What a keydown does, given the listed session ids in order and the id of the one on show. */
		keyDown(ev: Keys, ids: readonly string[], shown: string | undefined): KeyDown {
			if (isMod(ev.key) && holds(ev)) return ev.repeat ? "keep" : "reveal";
			if (isNew(ev)) return "new";
			const at = index(ev);
			const id = at === undefined ? undefined : ids[at];
			return id === undefined ? "hide" : { id, switch: id !== shown };
		},
		/**
		 * A keyup of one of the modifiers hides the numbers (undefined for other keys). Releasing Alt while they show
		 * would also open the browser's menu (Windows), so that one should be prevented.
		 */
		keyUp: (key: string, showing: boolean) => (isMod(key) ? { preventDefault: key === "Alt" && showing } : undefined),
	};
}
