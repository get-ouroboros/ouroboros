import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneSessions } from "../src/persist.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const DAY = 86_400_000;
const now = Date.parse("2026-06-01T00:00:00Z");
const ago = (days: number) => now - days * DAY;

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "ouro-prune-"));
	dirs.push(dir);
	/** A file whose mtime and (for json files with `updatedAt`) content say it is `days` old. */
	const put = (name: string, days: number, body: object = {}) => {
		const f = join(dir, name);
		writeFileSync(f, JSON.stringify({ updatedAt: new Date(ago(days)).toISOString(), ...body }));
		utimesSync(f, ago(days) / 1000, ago(days) / 1000);
	};
	const session = (id: string, days: number) => {
		put(`${id}.json`, days);
		put(`${id}.history.json`, days);
		put(`${id}.archive.json`, days);
	};
	const has = (name: string) => existsSync(join(dir, name));
	return { dir, put, session, has };
}

test("removes sessions older than the limit with all their files, keeps fresh and kept ones", () => {
	const { dir, session, has } = setup();
	session("aaaaaaaaaaaa", 100);
	session("bbbbbbbbbbbb", 10);
	session("cccccccccccc", 100);
	const removed = pruneSessions(30, ["cccccccccccc"], dir, now);
	expect(removed).toEqual(["aaaaaaaaaaaa"]);
	expect(has("aaaaaaaaaaaa.json") || has("aaaaaaaaaaaa.history.json") || has("aaaaaaaaaaaa.archive.json")).toBe(false);
	expect(has("bbbbbbbbbbbb.json") && has("bbbbbbbbbbbb.history.json") && has("bbbbbbbbbbbb.archive.json")).toBe(true);
	expect(has("cccccccccccc.json") && has("cccccccccccc.history.json")).toBe(true);
});

test("a fresh history keeps an old-looking session; without updatedAt the mtime decides", () => {
	const { dir, put, has } = setup();
	put("aaaaaaaaaaaa.json", 100);
	put("aaaaaaaaaaaa.history.json", 1);
	writeFileSync(join(dir, "bbbbbbbbbbbb.json"), "not json");
	utimesSync(join(dir, "bbbbbbbbbbbb.json"), ago(90) / 1000, ago(90) / 1000);
	writeFileSync(join(dir, "dddddddddddd.json"), "not json");
	utimesSync(join(dir, "dddddddddddd.json"), ago(2) / 1000, ago(2) / 1000);
	expect(pruneSessions(30, [], dir, now)).toEqual(["bbbbbbbbbbbb"]);
	expect(has("aaaaaaaaaaaa.json")).toBe(true);
	expect(has("dddddddddddd.json")).toBe(true);
});

test("workspace files: old ones go, but never one with a kept session, nor the sessions of a fresh or kept workspace", () => {
	const { dir, put, session, has } = setup();
	session("aaaaaaaaaaaa", 100);
	session("bbbbbbbbbbbb", 100);
	session("cccccccccccc", 100);
	session("dddddddddddd", 100);
	put("w00000000001.workspace.json", 100, { sessions: ["aaaaaaaaaaaa"] }); // old, nothing kept: removed
	put("w00000000002.workspace.json", 100, { sessions: ["bbbbbbbbbbbb"] }); // old but a member is kept
	put("w00000000003.workspace.json", 1, { sessions: ["cccccccccccc"] }); // fresh: its members stay
	const removed = pruneSessions(30, ["bbbbbbbbbbbb"], dir, now);
	expect(removed.toSorted()).toEqual(["aaaaaaaaaaaa", "dddddddddddd", "w00000000001"]);
	expect(has("w00000000001.workspace.json")).toBe(false);
	expect(has("w00000000002.workspace.json") && has("bbbbbbbbbbbb.json")).toBe(true);
	expect(has("w00000000003.workspace.json") && has("cccccccccccc.json")).toBe(true);
	// Keeping the workspace's own id protects it and its members, even members the CLI skipped.
	expect(pruneSessions(30, ["w00000000002"], dir, now)).toEqual([]);
});

test("leaves unrelated files and images/ alone; a missing directory is fine", () => {
	const { dir, put, has } = setup();
	mkdirSync(join(dir, "images"));
	writeFileSync(join(dir, "images", "abc.png"), "x");
	utimesSync(join(dir, "images", "abc.png"), ago(500) / 1000, ago(500) / 1000);
	put("notes.txt", 500);
	put("not-an-id!.json", 500);
	expect(pruneSessions(30, [], dir, now)).toEqual([]);
	expect(has("images/abc.png") && has("notes.txt") && has("not-an-id!.json")).toBe(true);
	expect(pruneSessions(30, [], join(dir, "missing"), now)).toEqual([]);
});

test("a workspace with a fresh member session is fresh: its file stays and it protects all its members", () => {
	const { dir, put, session, has } = setup();
	session("aaaaaaaaaaaa", 100);
	session("bbbbbbbbbbbb", 1);
	put("wwwwwwwwwwww.workspace.json", 100, { sessions: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] });
	expect(pruneSessions(30, [], dir, now)).toEqual([]);
	expect(has("wwwwwwwwwwww.workspace.json")).toBe(true);
	expect(has("aaaaaaaaaaaa.json")).toBe(true);
	expect(has("bbbbbbbbbbbb.json")).toBe(true);
});
