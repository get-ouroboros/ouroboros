import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, SettingsStore, settingsPath } from "../src/settings.ts";
import { appHome, sessionsDir } from "../src/persist.ts";
import { homedir } from "node:os";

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

test("appHome: $<APP>_HOME, else ~/.<app>; sessionsDir and settingsPath default under it", () => {
	const keys = ["MY_APP_HOME", "MY_APP_SESSIONS_DIR", "MY_APP_SETTINGS_FILE"];
	const saved = keys.map((k) => process.env[k]);
	try {
		for (const k of keys) delete process.env[k];
		expect(appHome("my-app")).toBe(join(homedir(), ".my-app"));
		process.env.MY_APP_HOME = "/tmp/myhome";
		expect(appHome("my-app")).toBe("/tmp/myhome");
		expect(sessionsDir("my-app")).toBe(join("/tmp/myhome", "sessions"));
		expect(settingsPath("my-app")).toBe(join("/tmp/myhome", "settings.json"));
		process.env.MY_APP_SESSIONS_DIR = "/tmp/s";
		process.env.MY_APP_SETTINGS_FILE = "/tmp/x.json";
		expect(sessionsDir("my-app")).toBe("/tmp/s");
		expect(settingsPath("my-app")).toBe("/tmp/x.json");
		process.env.MY_APP_SESSIONS_DIR = "";
		process.env.MY_APP_SETTINGS_FILE = "";
		expect(sessionsDir("my-app")).toBe(join("/tmp/myhome", "sessions"));
		expect(settingsPath("my-app")).toBe(join("/tmp/myhome", "settings.json"));
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
});

test("model picks are validated and merge per role and field", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	store.update({ models: { builder: { spec: "claude:opus", effort: "high" }, planner: { effort: "bogus", spec: 3 }, nope: { spec: "x" } } });
	expect(store.get().models).toEqual({ builder: { spec: "claude:opus", effort: "high" } });
	store.update({ models: { simplifier: { effort: "low" } } });
	store.update({ models: { builder: { effort: "max" } } });
	store.update({ preventSleep: false });
	const want = { builder: { spec: "claude:opus", effort: "max" }, simplifier: { effort: "low" } } as const;
	expect(store.get().models).toEqual(want);
	expect(new SettingsStore(path).get().models).toEqual(want);
});

test("loop prefs are validated and merge per field", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	store.update({ loop: { enabled: false, rounds: 3, finish: "pr" } });
	store.update({ loop: { rounds: 21, finish: "bogus", enabled: "yes" } });
	store.update({ loop: { rounds: 1.5 } });
	store.update({ loop: { rounds: 0 } });
	const want = { enabled: false, rounds: 0, finish: "pr" } as const;
	expect(store.get().loop).toEqual(want);
	expect(new SettingsStore(path).get().loop).toEqual(want);
});
