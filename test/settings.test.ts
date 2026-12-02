import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, SettingsStore } from "../src/settings.ts";

const dirs: string[] = [];
const tmpFile = () => {
	const d = mkdtempSync(join(tmpdir(), "ouro-settings-"));
	dirs.push(d);
	return join(d, "nested", "settings.json");
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("defaults when the file is missing or broken", () => {
	expect(new SettingsStore(tmpFile()).get()).toEqual(DEFAULT_SETTINGS);
	const d = mkdtempSync(join(tmpdir(), "ouro-settings-"));
	dirs.push(d);
	writeFileSync(join(d, "s.json"), "{nope");
	expect(new SettingsStore(join(d, "s.json")).get()).toEqual(DEFAULT_SETTINGS);
});

test("update saves known keys, ignores others, and survives a reload", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	const seen: unknown[] = [];
	store.subscribe((s) => seen.push(s));
	store.update({ allowClosedDisplaySleep: false, preventSleep: "yes", bogus: true });
	expect(store.get()).toEqual({ preventSleep: true, allowClosedDisplaySleep: false });
	expect(seen).toEqual([{ preventSleep: true, allowClosedDisplaySleep: false }]);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ preventSleep: true, allowClosedDisplaySleep: false });
	expect(new SettingsStore(path).get()).toEqual({ preventSleep: true, allowClosedDisplaySleep: false });
});
