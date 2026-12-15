import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listResumable } from "../src/persist.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const iso = (n: number) => new Date(n).toISOString();

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ouro-resumable-"));
	dirs.push(dir);
	const session = (id: string, at: number, o: { started?: boolean; root?: string; cwd?: string; updatedAt?: unknown } = {}) =>
		writeFileSync(
			join(dir, `${id}.json`),
			JSON.stringify({ id, cwd: o.cwd ?? `/cwd/${id}`, ...(o.root && { root: o.root }), updatedAt: "updatedAt" in o ? o.updatedAt : iso(at), roles: { builder: { spec: "claude:x", ...(o.started !== false && { sessionId: "sdk" }) } } }),
		);
	const history = (id: string, h: object | string) => writeFileSync(join(dir, `${id}.history.json`), typeof h === "string" ? h : JSON.stringify(h));
	const workspace = (id: string, sessions: string[], at: number) => writeFileSync(join(dir, `${id}.workspace.json`), JSON.stringify({ id, sessions, updatedAt: iso(at) }, null, "\t"));
	return { dir, session, history, workspace };
}

test("lists workspaces and unlisted started sessions, newest first; members aren't listed separately", () => {
	const { dir, session, history, workspace } = setup();
	session("aaaaaaaaaaaa", 1000, { root: "/proj" });
	session("bbbbbbbbbbbb", 5000);
	session("cccccccccccc", 3000);
	session("dddddddddddd", 9000, { started: false });
	workspace("wwwwwwwwwwww", ["aaaaaaaaaaaa", "bbbbbbbbbbbb"], 2000);
	history("aaaaaaaaaaaa", { title: "Fix  the\n bug", events: [] });
	const list = listResumable(dir);
	expect(list).toEqual([
		{ id: "wwwwwwwwwwww", kind: "workspace", title: "Fix the bug", dir: "/proj", sessions: 2, updatedAt: 5000 },
		{ id: "cccccccccccc", kind: "session", title: "", dir: "/cwd/cccccccccccc", sessions: 1, updatedAt: 3000 },
	]);
});

test("title falls back to lastTask and decodes escapes", () => {
	const { dir, session, history } = setup();
	session("aaaaaaaaaaaa", 1000);
	session("bbbbbbbbbbbb", 2000);
	session("cccccccccccc", 3000);
	history("aaaaaaaaaaaa", { lastTask: "  do \"it\"\nthen more", events: [] });
	history("bbbbbbbbbbbb", { title: "caf\u00e9 \\ \"q\"", titleManual: true, lastTask: "x", events: [] });
	history("cccccccccccc", '{\n  "title": "tab\\there \\u00e9",\n  "events": []}');
	const t = Object.fromEntries(listResumable(dir).map((e) => [e.id, e.title]));
	expect(t).toEqual({ aaaaaaaaaaaa: 'do "it" then more', bbbbbbbbbbbb: 'café \\ "q"', cccccccccccc: "tab here é" });
});

test("a title inside events doesn't leak", () => {
	const { dir, session, history } = setup();
	session("aaaaaaaaaaaa", 1000);
	session("bbbbbbbbbbbb", 2000);
	history("aaaaaaaaaaaa", { events: [{ type: "x", title: "leak", lastTask: "leak" }] });
	history("bbbbbbbbbbbb", { lastTask: "real", events: [{ title: "leak" }] });
	const t = Object.fromEntries(listResumable(dir).map((e) => [e.id, e.title]));
	expect(t).toEqual({ aaaaaaaaaaaa: "", bbbbbbbbbbbb: "real" });
});

test("skips malformed files and workspaces with no loadable session; falls back to mtime", () => {
	const { dir, session, workspace } = setup();
	mkdirSync(join(dir, "images"));
	writeFileSync(join(dir, "badbadbadbad.json"), "{nope");
	writeFileSync(join(dir, "badbadbadbad.workspace.json"), "{nope");
	writeFileSync(join(dir, "aaaaaaaaaaaa.archive.json"), "{}");
	workspace("wwwwwwwwwwww", ["missingmissing", "badbadbadbad"], 1000);
	session("cccccccccccc", 0, { updatedAt: "garbage" });
	utimesSync(join(dir, "cccccccccccc.json"), 7, 7);
	expect(listResumable(dir)).toEqual([{ id: "cccccccccccc", kind: "session", title: "", dir: "/cwd/cccccccccccc", sessions: 1, updatedAt: 7000 }]);
	expect(listResumable(join(dir, "nonexistent"))).toEqual([]);
});

test("a workspace counts only its loadable members", () => {
	const { dir, session, workspace } = setup();
	session("bbbbbbbbbbbb", 1000, { root: "/r" });
	workspace("wwwwwwwwwwww", ["missingmissing", "bbbbbbbbbbbb"], 500);
	expect(listResumable(dir)).toEqual([{ id: "wwwwwwwwwwww", kind: "workspace", title: "", dir: "/r", sessions: 1, updatedAt: 1000 }]);
});
