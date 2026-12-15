import { expect, test } from "bun:test";
import { CliError, parseCli, resumeCommand } from "../src/cli.ts";
import { filterEntries, formatRow, initialPick, parseKeys, pickReduce, relativeTime, renderPick, scopeEntries, visibleEntries, type PickState } from "../src/resume-picker.ts";

const entry = (id: string, over: Partial<Parameters<typeof formatRow>[0]> = {}) => ({ id, kind: "session" as const, title: `title ${id}`, dir: "/work/a", sessions: 1, updatedAt: 0, ...over });

test("resumeCommand: only a first positional `resume` is the command", () => {
	expect(resumeCommand([])).toBeUndefined();
	expect(resumeCommand(["fix the bug"])).toBeUndefined();
	expect(resumeCommand(["--", "resume", "x"])).toBeUndefined();
	expect(resumeCommand(["task", "resume"])).toBeUndefined();
	expect(resumeCommand(["rc", "resume"])).toBeUndefined();
	expect(resumeCommand(["--bogus", "resume"])).toBeUndefined();
});

test("resumeCommand: id, --all and the remaining arguments", () => {
	expect(resumeCommand(["resume"])).toEqual({ kind: "pick", all: false, rest: [] });
	expect(resumeCommand(["resume", "abc"])).toEqual({ kind: "id", id: "abc", rest: [] });
	expect(resumeCommand(["--yolo", "resume", "--all", "--port", "5000", "--cwd=/x"])).toEqual({ kind: "pick", all: true, cwd: "/x", rest: ["--yolo", "--port", "5000", "--cwd=/x"] });
	expect(resumeCommand(["resume", "--open", "abc"])).toEqual({ kind: "id", id: "abc", rest: ["--open"] });
	// An option value that looks like a flag is ambiguous: left to parseCli, which reports it.
	expect(resumeCommand(["resume", "--cwd", "-h"])).toBeUndefined();
	expect(() => parseCli(["resume", "--cwd", "-h"], () => { throw new Error("x"); })).toThrow(CliError);
	expect(resumeCommand(["resume", "--builder-model", "--cwd"])).toBeUndefined();
});

test("resumeCommand: --help and --version are left to parseCli", () => {
	for (const a of ["-h", "--help", "-v", "--version", "-hv"]) expect(resumeCommand(["resume", a])).toBeUndefined();
});

test("resumeCommand: errors", () => {
	expect(() => resumeCommand(["resume", "a", "b"])).toThrow(CliError);
	expect(() => resumeCommand(["resume", "--resume", "a"])).toThrow(CliError);
	expect(() => resumeCommand(["resume", "-r", "a"])).toThrow(CliError);
	expect(() => resumeCommand(["resume", "--all", "a"])).toThrow(CliError);
});

test("parseCli rejects --all outside resume", () => {
	expect(() => parseCli(["--all"], () => { throw new Error("no"); })).toThrow("--all is only valid");
});

test("relativeTime", () => {
	const now = Date.parse("2026-11-20T12:00:00Z");
	const ago = (s: number) => relativeTime(now - s * 1000, now);
	expect(ago(5)).toBe("just now");
	expect(ago(5 * 60)).toBe("5m ago");
	expect(ago(3 * 3600)).toBe("3h ago");
	expect(ago(30 * 3600)).toBe("yesterday");
	expect(ago(4 * 86400)).toBe("4d ago");
	expect(relativeTime(Date.parse("2026-11-02T10:00:00Z"), now)).toBe("2026-11-02");
	expect(relativeTime(now + 5000, now)).toBe("just now");
});

test("filterEntries matches every term, case-insensitively, over title, dir and id", () => {
	const es = [entry("abc1", { title: "Fix Login bug" }), entry("def2", { title: "Docs", dir: "/work/site" })];
	expect(filterEntries(es, "")).toEqual(es);
	expect(filterEntries(es, "login").map((e) => e.id)).toEqual(["abc1"]);
	expect(filterEntries(es, "fix  BUG").map((e) => e.id)).toEqual(["abc1"]);
	expect(filterEntries(es, "work site").map((e) => e.id)).toEqual(["def2"]);
	expect(filterEntries(es, "DEF2").map((e) => e.id)).toEqual(["def2"]);
	expect(filterEntries(es, "login docs")).toEqual([]);
});

test("scopeEntries keeps the current directory, falling back to everything", () => {
	const es = [entry("a", { dir: "/x" }), entry("b", { dir: "/y" })];
	expect(scopeEntries(es, "/x", false)).toEqual({ entries: [es[0]!], fellBack: false });
	expect(scopeEntries(es, "/z", false)).toEqual({ entries: es, fellBack: true });
	expect(scopeEntries(es, "/x", true)).toEqual({ entries: es, fellBack: false });
	expect(scopeEntries([], "/x", false)).toEqual({ entries: [], fellBack: false });
});

test("formatRow fits the width and shows the pieces", () => {
	const now = 10 * 60_000;
	const e = entry("a", { title: "Fix the login bug", sessions: 3, dir: "/work/a", updatedAt: now - 5 * 60_000 });
	const row = formatRow(e, 80, now, true, true);
	expect(row).toBe("❯ 5m ago      Fix the login bug +3  /work/a");
	expect(formatRow(e, 80, now, false)).toBe("  5m ago      Fix the login bug +3");
	expect(formatRow(entry("a", { title: "" }), 80, now, false)).toContain("(untitled)");
	for (const w of [5, 12, 20, 30]) {
		const r = formatRow(e, w, now, false, true);
		expect(r.length).toBeLessThanOrEqual(w);
		expect(r.endsWith("…")).toBe(true);
	}
	// ANSI codes don't count toward the width.
	// oxlint-disable-next-line no-control-regex
	const ansi = /\x1b\[[0-9;]*m/g;
	const styled = formatRow(e, 20, now, false, true, (sgr, t) => `\x1b[${sgr}m${t}\x1b[0m`);
	expect(styled.replace(ansi, "").length).toBeLessThanOrEqual(20);
});

test("parseKeys decodes arrows, a lone escape, control keys and text", () => {
	expect(parseKeys("\x1b[A\x1b[B\x1bOA")).toEqual([{ name: "up" }, { name: "down" }, { name: "up" }]);
	expect(parseKeys("\x1b")).toEqual([{ name: "esc" }]);
	expect(parseKeys("\x03")).toEqual([{ name: "esc" }]);
	expect(parseKeys("\x1b[5~\x1b[6~\x1b[H\x1b[F")).toEqual([{ name: "pageup" }, { name: "pagedown" }, { name: "home" }, { name: "end" }]);
	expect(parseKeys("\r\x7f")).toEqual([{ name: "enter" }, { name: "backspace" }]);
	expect(parseKeys("a\x1b[1;5C b")).toEqual([{ name: "char", text: "a" }, { name: "char", text: " " }, { name: "char", text: "b" }]);
});

const stateOf = (n: number, rows = 3): PickState => initialPick(Array.from({ length: n }, (_, i) => entry(`id${i}`, { title: i % 2 ? "odd" : "even" })), rows);
const step = (s: PickState, ...names: Parameters<typeof pickReduce>[1]["name"][]): PickState => names.reduce((st, name) => pickReduce(st, { name } as never) as PickState, s);

test("picker reducer: navigation is bounded and keeps the selection visible", () => {
	let s = stateOf(10);
	expect(step(s, "up").selected).toBe(0);
	s = step(s, "down", "down", "down", "down");
	expect(s.selected).toBe(4);
	expect(s.offset).toBe(2);
	s = step(s, "end");
	expect(s.selected).toBe(9);
	expect(step(s, "down").selected).toBe(9);
	expect(s.offset).toBe(7);
	s = step(s, "pageup");
	expect(s.selected).toBe(6);
	expect(step(s, "home")).toMatchObject({ selected: 0, offset: 0 });
	expect(step(stateOf(10), "pagedown").selected).toBe(3);
});

test("picker reducer: typing filters and resets the selection", () => {
	let s = step(stateOf(10), "down", "down");
	s = pickReduce(s, { name: "char", text: "o" }) as PickState;
	expect(s).toMatchObject({ query: "o", selected: 0, offset: 0 });
	s = pickReduce(s, { name: "char", text: "d" }) as PickState;
	expect(visibleEntries(s).every((e) => e.title === "odd")).toBe(true);
	const shown = renderPick(s, 80, 0, false);
	expect(shown.some((l) => l.includes("odd"))).toBe(true);
	expect(shown.some((l) => l.includes("even"))).toBe(false);
	s = step(s, "backspace", "backspace", "backspace");
	expect(s.query).toBe("");
	// Backspace removes a whole character, not half of a surrogate pair.
	s = pickReduce(pickReduce(s, { name: "char", text: "a" }) as PickState, { name: "char", text: "😀" }) as PickState;
	expect(step(s, "backspace").query).toBe("a");
});

test("formatRow keeps a gap between a date and the title", () => {
	const now = Date.parse("2026-12-15T00:00:00Z");
	expect(formatRow(entry("a", { title: "Fix it", updatedAt: Date.parse("2026-11-02T00:00:00Z") }), 80, now, false)).toBe("  2026-11-02  Fix it");
});

test("renderPick clips a long filter to its end so the line never wraps", () => {
	let s = stateOf(3);
	for (const c of "x".repeat(70) + "END") s = pickReduce(s, { name: "char", text: c }) as PickState;
	const lines = renderPick(s, 40, 0, false);
	for (const l of lines) expect(l.length).toBeLessThan(40);
	expect(lines[1]).toContain("…");
	expect(lines[1]).toContain("END");
});

test("parseKeys skips terminal string replies", () => {
	expect(parseKeys("\x1b]11;rgb:0000/0000/0000\x07a")).toEqual([{ name: "char", text: "a" }]);
	expect(parseKeys("\x1bPtmux\x1b\\b")).toEqual([{ name: "char", text: "b" }]);
});

test("picker reducer: enter picks, but not from an empty list; esc cancels", () => {
	expect(pickReduce(step(stateOf(3), "down"), { name: "enter" })).toEqual({ done: "id1" });
	const none = pickReduce(stateOf(3), { name: "char", text: "zzz" }) as PickState;
	expect(pickReduce(none, { name: "enter" })).toBe(none);
	expect(step(none, "down", "end").selected).toBe(0);
	expect(pickReduce(stateOf(3), { name: "esc" })).toEqual({ done: undefined });
});

test("renderPick shows hints for the hidden rows and never exceeds the width", () => {
	const s = step(stateOf(10), "end");
	const lines = renderPick(s, 40, 0, true);
	expect(lines.some((l) => l.includes("↑ 7 more"))).toBe(true);
	expect(renderPick(stateOf(10), 40, 0, false).some((l) => l.includes("↓ 7 more"))).toBe(true);
	for (const l of lines) expect(l.length).toBeLessThan(40);
});
