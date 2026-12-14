import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
	expect(store.get()).toEqual({ preventSleep: true, allowDisplaySleep: false, allowClosedDisplaySleep: false, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });
	expect(seen).toEqual([{ preventSleep: true, allowDisplaySleep: false, allowClosedDisplaySleep: false, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] }]);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ preventSleep: true, allowDisplaySleep: false, allowClosedDisplaySleep: false, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });
	expect(new SettingsStore(path).get()).toEqual({ preventSleep: true, allowDisplaySleep: false, allowClosedDisplaySleep: false, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });
	// Owner-only: it holds the ntfy topic and token.
	expect(statSync(path).mode & 0o777).toBe(0o600);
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

test("loopEnabled is not a setting: a patch with it is ignored and nothing is written", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	store.update({ loopEnabled: false });
	expect("loopEnabled" in store.get()).toBe(false);
	expect(existsSync(path)).toBe(false);
	store.update({ preventSleep: false });
	expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("loopEnabled");
});

test("old keys in the file are ignored and dropped on the next save", () => {
	const path = tmpFile();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ preventSleep: false, models: { builder: { spec: "claude:opus" } }, loop: { enabled: false, rounds: 3 }, loopEnabled: false }));
	const store = new SettingsStore(path);
	expect(store.get()).toEqual({ preventSleep: false, allowDisplaySleep: false, allowClosedDisplaySleep: true, checkUpdates: true, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });
	store.update({ allowClosedDisplaySleep: false, checkUpdates: false });
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ preventSleep: false, allowDisplaySleep: false, allowClosedDisplaySleep: false, checkUpdates: false, ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });
	expect(new SettingsStore(path).get().checkUpdates).toBe(false);
});

test("ntfy settings: trimmed, validated on update (throws, changes nothing) and ignored when invalid in the file", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	store.update({ ntfyUrl: "  https://ntfy.sh/my_topic-1 ", ntfyToken: " tk_abc " });
	expect(store.get()).toMatchObject({ ntfyUrl: "https://ntfy.sh/my_topic-1", ntfyToken: "tk_abc" });
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ ntfyUrl: "https://ntfy.sh/my_topic-1", ntfyToken: "tk_abc" });
	expect(new SettingsStore(path).get().ntfyUrl).toBe("https://ntfy.sh/my_topic-1");
	store.update({ ntfyUrl: "http://localhost:8080/sub/path/topic" });
	for (const bad of ["ftp://x/topic", "ntfy.sh/topic", "https://ntfy.sh/", "https://ntfy.sh/a b", "https://u:p@ntfy.sh/topic", "https://ntfy.sh/topic/", `https://ntfy.sh/${"a".repeat(65)}`, `https://ntfy.sh/${"a".repeat(2100)}`, 5]) {
		expect(() => store.update({ preventSleep: false, ntfyUrl: bad })).toThrow();
	}
	expect(() => store.update({ ntfyToken: "has space" })).toThrow();
	expect(() => store.update({ ntfyToken: "x".repeat(513) })).toThrow();
	expect(() => store.update({ ntfyToken: "caf\u00e9" })).toThrow();
	expect(store.get()).toMatchObject({ preventSleep: true, ntfyUrl: "http://localhost:8080/sub/path/topic", ntfyToken: "tk_abc" });
	store.update({ ntfyUrl: "  ", ntfyToken: "" });
	expect(store.get()).toMatchObject({ ntfyUrl: "", ntfyToken: "", cleanupPeriodDays: 30, maxUploadMB: 10, agyFallbacks: [] });

	writeFileSync(path, JSON.stringify({ ntfyUrl: "javascript:alert(1)", ntfyToken: "a b", preventSleep: false }));
	expect(new SettingsStore(path).get()).toMatchObject({ ntfyUrl: "", ntfyToken: "", preventSleep: false });
});

test("cleanupPeriodDays: a whole number from 1 to 36500; invalid is dropped from the file and throws on update", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	expect(store.get().cleanupPeriodDays).toBe(30);
	store.update({ cleanupPeriodDays: 90 });
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ cleanupPeriodDays: 90 });
	expect(new SettingsStore(path).get().cleanupPeriodDays).toBe(90);
	for (const bad of [0, -1, 1.5, 36501, "30", null, Number.NaN]) expect(() => store.update({ cleanupPeriodDays: bad })).toThrow(/days/);
	expect(store.get().cleanupPeriodDays).toBe(90);
	expect(new SettingsStore(path).get().cleanupPeriodDays).toBe(90);
	writeFileSync(path, JSON.stringify({ cleanupPeriodDays: 0, preventSleep: false }));
	expect(new SettingsStore(path).get()).toMatchObject({ cleanupPeriodDays: 30, preventSleep: false });
});

test("agyFallbacks: a list of agy ids and opencode entries; bad entries are dropped from the file and throw on update", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	expect(store.get().agyFallbacks).toEqual([]);
	store.update({ agyFallbacks: [" claude-opus-5-5-high ", "opencode:google-ai-plan", "opencode:google-ai-plan/gemini-4-neon-high"] });
	expect(store.get().agyFallbacks).toEqual(["claude-opus-5-5-high", "opencode:google-ai-plan", "opencode:google-ai-plan/gemini-4-neon-high"]);
	// Saving another setting leaves it alone.
	store.update({ preventSleep: false });
	expect(new SettingsStore(path).get().agyFallbacks).toHaveLength(3);
	for (const bad of ["gemini", [""], ["a b"], ["opencode:"], [5], ["opencode:/x"]]) expect(() => store.update({ agyFallbacks: bad })).toThrow();
	expect(store.get().agyFallbacks).toHaveLength(3);
	writeFileSync(path, JSON.stringify({ agyFallbacks: ["gemini-4-neon-high", "no good", "opencode:google-ai-plan", 7] }));
	expect(new SettingsStore(path).get().agyFallbacks).toEqual(["gemini-4-neon-high", "opencode:google-ai-plan"]);
	writeFileSync(path, JSON.stringify({ agyFallbacks: "nope" }));
	expect(new SettingsStore(path).get().agyFallbacks).toEqual([]);
});

test("maxUploadMB: a whole number from 1 to 100; invalid is dropped from the file and throws on update", () => {
	const path = tmpFile();
	const store = new SettingsStore(path);
	expect(store.get().maxUploadMB).toBe(10);
	store.update({ maxUploadMB: 50 });
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ maxUploadMB: 50 });
	expect(new SettingsStore(path).get().maxUploadMB).toBe(50);
	for (const bad of [0, -1, 1.5, 101, "10", null, Number.NaN]) expect(() => store.update({ maxUploadMB: bad })).toThrow(/MB/);
	expect(store.get().maxUploadMB).toBe(50);
	writeFileSync(path, JSON.stringify({ maxUploadMB: 0, preventSleep: false }));
	expect(new SettingsStore(path).get()).toMatchObject({ maxUploadMB: 10, preventSleep: false });
});
