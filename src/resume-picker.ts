// `ouroboros resume`: the list of saved sessions and the terminal picker that chooses one. The helpers and the key
// reducer are pure so they can be tested; pickSession wires them to the terminal.

import type { ResumableEntry } from "@get-ouroboros/ouroboros-core";
import { styler } from "./banner.ts";

type Style = (sgr: string, text: string) => string;
const plain: Style = (_, text) => text;

/** How long ago `ms` was: "just now", "5m ago", "3h ago", "yesterday", "4d ago", then a date ("2026-11-02"). */
export function relativeTime(ms: number, now: number): string {
	const s = Math.max(0, Math.floor((now - ms) / 1000));
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)}m ago`;
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
	const days = Math.floor(s / 86400);
	if (days === 1) return "yesterday";
	if (days < 7) return `${days}d ago`;
	return new Date(ms).toISOString().slice(0, 10);
}

/** The entries whose title, directory or id contain every whitespace-separated term of `query`, ignoring case. */
export function filterEntries(entries: ResumableEntry[], query: string): ResumableEntry[] {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (!terms.length) return entries;
	return entries.filter((e) => {
		const hay = `${e.title}\n${e.dir}\n${e.id}`.toLowerCase();
		return terms.every((t) => hay.includes(t));
	});
}

/** The entries to offer: those launched in `cwd`, or all of them with `all`, or when none are (`fellBack`). */
export function scopeEntries(entries: ResumableEntry[], cwd: string, all: boolean): { entries: ResumableEntry[]; fellBack: boolean } {
	if (all) return { entries, fellBack: false };
	const here = entries.filter((e) => e.dir === cwd);
	return here.length || !entries.length ? { entries: here, fellBack: false } : { entries, fellBack: true };
}

const tilde = (dir: string, home = process.env.HOME) => (home && (dir === home || dir.startsWith(`${home}/`)) ? `~${dir.slice(home.length)}` : dir);

/** Fits the longest time, a date ("2026-11-02"), and a gap before the title. */
const TIME_WIDTH = 12;

/**
 * One picker row, at most `width` visible columns (ANSI codes don't count; a longer row ends in "…"): the marker,
 * when it was last used, the title, `+N` for a workspace of several sessions and, with `showDir`, its directory.
 */
export function formatRow(entry: ResumableEntry, width: number, now: number, selected: boolean, showDir = false, style: Style = plain): string {
	const parts: [sgr: string, text: string][] = [
		[selected ? "1;36" : "", selected ? "❯ " : "  "],
		["2", relativeTime(entry.updatedAt, now).padEnd(TIME_WIDTH)],
		entry.title ? [selected ? "1" : "", entry.title.replace(/\s+/g, " ")] : ["2", "(untitled)"],
	];
	if (entry.sessions > 1) parts.push(["33", ` +${entry.sessions}`]);
	if (showDir) parts.push(["2", `  ${tilde(entry.dir)}`]);
	const total = parts.reduce((n, [, t]) => n + t.length, 0);
	let room = total > width ? Math.max(0, width - 1) : total;
	const out: string[] = [];
	for (const [sgr, text] of parts) {
		const clipped = text.length > room;
		const shown = clipped ? `${text.slice(0, room)}…` : text;
		if (room > 0 || clipped) out.push(sgr ? style(sgr, shown) : shown);
		if (clipped) break;
		room -= text.length;
	}
	return out.join("");
}

/** The non-interactive listing: one entry per line (id, last used, sessions, title, directory) and the resume hint. */
export function formatPlainList(entries: ResumableEntry[], now: number): string {
	const lines = entries.map((e) => [e.id, relativeTime(e.updatedAt, now), `${e.sessions} ${e.sessions === 1 ? "session" : "sessions"}`, e.title || "(untitled)", tilde(e.dir)].join("  "));
	return [...lines, "", "Resume one with: ouroboros resume <id>"].join("\n");
}

export type PickKey = { name: "up" | "down" | "pageup" | "pagedown" | "home" | "end" | "enter" | "esc" | "backspace" | "clear" } | { name: "char"; text: string };

/** The keys in a chunk of terminal input. A lone ESC is Esc; arrows and the other escape sequences are decoded. */
export function parseKeys(data: string): PickKey[] {
	const keys: PickKey[] = [];
	const CSI: Record<string, PickKey["name"]> = { A: "up", B: "down", H: "home", F: "end", "1~": "home", "4~": "end", "7~": "home", "8~": "end", "5~": "pageup", "6~": "pagedown" };
	for (let i = 0; i < data.length; ) {
		const c = data[i] as string;
		if (c === "\x1b") {
			if (i === data.length - 1) {
				keys.push({ name: "esc" });
				break;
			}
			// oxlint-disable-next-line no-control-regex
			const m = /^\x1b(?:\[([0-?]*)[ -/]*([@-~])|O([@-~]))/.exec(data.slice(i));
			if (!m) {
				// A string reply (OSC/DCS/APC/PM, e.g. a background-color report) is skipped whole; anything else is Alt+key.
				// oxlint-disable-next-line no-control-regex
				const reply = /^\x1b[\]P_^][^\x03\x04\x07\x1b]*(?:\x07|\x1b\\)?/.exec(data.slice(i));
				i += reply ? reply[0].length : 2;
				continue;
			}
			const name = m[3] ? CSI[m[3]] : CSI[m[1] ? `${m[1]}${m[2]}` : (m[2] as string)];
			if (name) keys.push({ name } as PickKey);
			i += m[0].length;
		} else if (c === "\r" || c === "\n") {
			keys.push({ name: "enter" });
			i++;
		} else if (c === "\x7f" || c === "\b") {
			keys.push({ name: "backspace" });
			i++;
		} else if (c === "\x03" || c === "\x04") {
			keys.push({ name: "esc" });
			i++;
		} else if (c === "\x10") {
			keys.push({ name: "up" });
			i++;
		} else if (c === "\x0e") {
			keys.push({ name: "down" });
			i++;
		} else if (c === "\x15") {
			keys.push({ name: "clear" });
			i++;
		} else if (c >= " ") {
			const text = String.fromCodePoint(data.codePointAt(i) as number);
			keys.push({ name: "char", text });
			i += text.length;
		} else i++;
	}
	return keys;
}

export interface PickState {
	entries: ResumableEntry[];
	query: string;
	/** Index into the filtered entries. */
	selected: number;
	/** The first visible filtered entry. */
	offset: number;
	/** How many rows the list shows at once. */
	rows: number;
}

export const initialPick = (entries: ResumableEntry[], rows: number): PickState => ({ entries, query: "", selected: 0, offset: 0, rows: Math.max(1, rows) });

export const visibleEntries = (s: PickState) => filterEntries(s.entries, s.query);

/** Moves the selection to `to` (clamped to the filtered list) and scrolls it into view. */
function select(s: PickState, to: number, count: number): PickState {
	const selected = Math.max(0, Math.min(count - 1, to));
	const offset = Math.max(0, Math.min(selected < s.offset ? selected : selected >= s.offset + s.rows ? selected - s.rows + 1 : s.offset, count - s.rows));
	return { ...s, selected, offset };
}

/** The picker's input handling: the next state, or `done` with the chosen id (undefined: cancelled). */
export function pickReduce(s: PickState, key: PickKey): PickState | { done: string | undefined } {
	const list = visibleEntries(s);
	switch (key.name) {
		case "esc":
			return { done: undefined };
		case "enter":
			return list[s.selected] ? { done: list[s.selected]?.id } : s;
		case "up":
			return select(s, s.selected - 1, list.length);
		case "down":
			return select(s, s.selected + 1, list.length);
		case "pageup":
			return select(s, s.selected - s.rows, list.length);
		case "pagedown":
			return select(s, s.selected + s.rows, list.length);
		case "home":
			return select(s, 0, list.length);
		case "end":
			return select(s, list.length - 1, list.length);
		case "backspace":
			return s.query ? { ...s, query: [...s.query].slice(0, -1).join(""), selected: 0, offset: 0 } : s;
		case "clear":
			return { ...s, query: "", selected: 0, offset: 0 };
		case "char":
			return { ...s, query: s.query + key.text, selected: 0, offset: 0 };
	}
}

/** The picker's lines for a terminal `width` wide, each shorter than the width so none wraps. */
export function renderPick(s: PickState, width: number, now: number, showDir: boolean, style: Style = plain): string[] {
	const w = Math.max(10, width - 1);
	const clip = (text: string) => (text.length > w ? `${text.slice(0, w - 1)}…` : text);
	const list = visibleEntries(s);
	const title = "Resume a session";
	const header = clip(`${title}  (↑↓ select · type to filter · enter resume · esc cancel)`);
	const label = "Filter: ";
	// The query's end (where typing happens) stays visible: a longer one loses its start, so the line never wraps.
	const room = Math.max(1, w - label.length - 1);
	const query = s.query.length > room ? `…${s.query.slice(s.query.length - room + 1)}` : s.query;
	const lines = [
		style("1", header.slice(0, title.length)) + style("2", header.slice(title.length)),
		`${style("2", label)}${query}${style("7", " ")}`,
	];
	const note = (text: string) => style("2", clip(text));
	if (s.offset > 0) lines.push(note(`  ↑ ${s.offset} more`));
	for (let i = s.offset; i < Math.min(list.length, s.offset + s.rows); i++) lines.push(formatRow(list[i] as ResumableEntry, w, now, i === s.selected, showDir, style));
	if (!list.length) lines.push(note("  No matching sessions"));
	const below = list.length - s.offset - s.rows;
	if (below > 0) lines.push(note(`  ↓ ${below} more`));
	return lines;
}

export interface PickOptions {
	/** List the directory of each session (sessions beyond the current directory are shown). */
	showDir: boolean;
	now?: number;
}

/**
 * Lets the user pick one of `entries` on the terminal and returns its id (undefined: cancelled). Without a terminal
 * (stdin or stdout piped) it prints the plain list instead and returns undefined.
 */
export async function pickSession(entries: ResumableEntry[], opts: PickOptions): Promise<string | undefined> {
	const now = opts.now ?? Date.now();
	const { stdin, stdout } = process;
	if (!stdin.isTTY || !stdout.isTTY) {
		console.log(formatPlainList(entries, now));
		return undefined;
	}
	const style = styler(stdout);
	const rowsFor = () => Math.max(3, Math.min(15, (stdout.rows || 24) - 6));
	let state = initialPick(entries, rowsFor());
	let drawn = 0;
	const draw = () => {
		const lines = renderPick(state, stdout.columns || 80, now, opts.showDir, style);
		let out = drawn ? `\x1b[${drawn}A\r` : "";
		for (const l of lines) out += `${l}\x1b[K\n`;
		out += "\x1b[J";
		drawn = lines.length;
		stdout.write(out);
	};
	const erase = () => {
		if (drawn) stdout.write(`\x1b[${drawn}A\r\x1b[J`);
		drawn = 0;
	};
	return new Promise<string | undefined>((resolve) => {
		let finished = false;
		const finish = (id: string | undefined) => {
			if (finished) return;
			finished = true;
			stdin.off("data", onData);
			stdout.off("resize", onResize);
			process.off("SIGINT", onSigint);
			process.off("exit", restore);
			try {
				erase();
			} finally {
				restore();
			}
			resolve(id);
		};
		const restore = () => {
			stdout.write("\x1b[?25h");
			if (stdin.isTTY) stdin.setRawMode(false);
			stdin.pause();
		};
		const onData = (chunk: Buffer | string) => {
			for (const key of parseKeys(chunk.toString())) {
				const next = pickReduce(state, key);
				if ("done" in next) return finish(next.done);
				state = next;
			}
			draw();
		};
		const onResize = () => {
			state = select({ ...state, rows: rowsFor() }, state.selected, visibleEntries(state).length);
			draw();
		};
		const onSigint = () => finish(undefined);
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
		stdout.on("resize", onResize);
		process.on("SIGINT", onSigint);
		process.on("exit", restore);
		stdout.write("\x1b[?25l");
		draw();
	});
}
