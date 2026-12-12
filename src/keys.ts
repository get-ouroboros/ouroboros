// A terminal escape sequence: CSI (arrows, F-keys with modifiers, cursor reports), SS3 (F1–F4), OSC/DCS/APC/PM string
// replies (a background-color reply "\x1b]11;rgb:…\x07" holds r and b) or Alt+key. Its last character may be a bound
// key (F3 is "\x1bOR"), so these are dropped before matching. A string reply's end is optional (it may arrive split
// across reads), but it never runs over Ctrl+C/D, which are always kept.
// oxlint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O[@-~]|[\]P_^][^\x03\x04\x07\x1b]*(?:\x07|\x1b\\)?|[^\x03\x04])/g;

/** The key presses in a chunk of terminal input, with escape sequences (and the letters inside them) removed. */
export function keyPresses(data: string): string {
	return data.replace(ESCAPE_SEQUENCE, "");
}
