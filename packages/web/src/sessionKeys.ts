// Ctrl+1..9 session hotkeys: which listed session a keydown picks. Pure, so it can be tested without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/**
 * The 0-based list position Ctrl+digit picks, or undefined for any other key. The digit comes from `key` (top row, or
 * the numpad with NumLock on), else from a top-row `code` (layouts such as AZERTY, whose unshifted top row is not
 * digits). Not a numpad `code` alone: with NumLock off those keys are arrows, Home, End and Page Up/Down.
 */
export function sessionKeyIndex(ev: Keys): number | undefined {
	if (!ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return undefined;
	const digit = /^[1-9]$/.test(ev.key) ? ev.key : /^Digit([1-9])$/.exec(ev.code)?.[1];
	return digit ? Number(digit) - 1 : undefined;
}

/**
 * What a keydown does to the session list: undefined when it is not a hotkey for a listed session (let it through),
 * else the picked session's id and whether to switch to it (not when it is `shown`, the session on show).
 */
export function sessionKeyPick(ev: Keys, ids: readonly string[], shown: string | undefined): { id: string; switch: boolean } | undefined {
	const at = sessionKeyIndex(ev);
	const id = at === undefined ? undefined : ids[at];
	return id === undefined ? undefined : { id, switch: id !== shown };
}
