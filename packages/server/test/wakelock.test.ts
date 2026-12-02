import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS, type GlobalSettings } from "../src/settings.ts";
import { PMSET_NOTICE, WakeLock, type WakeLockDeps } from "../src/wakelock.ts";

function fake(pmsetCode = 0) {
	const log: string[] = [];
	let live = 0;
	const deps: WakeLockDeps = {
		spawn: (cmd) => {
			log.push(`spawn ${cmd.join(" ")}`);
			live++;
			return { kill: () => (live--, log.push("kill")) };
		},
		run: async (cmd) => (log.push(`run ${cmd.slice(-1)[0]}`), pmsetCode),
		runSync: (cmd) => (log.push(`runSync ${cmd.slice(-1)[0]}`), 0),
		platform: "darwin",
		pid: 42,
	};
	return { deps, log, live: () => live };
}
const lock = (f: ReturnType<typeof fake>, s: Partial<GlobalSettings> = {}) => new WakeLock({ ...DEFAULT_SETTINGS, ...s }, f.deps);

test("one caffeinate while busy, stopped when idle again", () => {
	const f = fake();
	const w = lock(f);
	w.setBusy(true);
	w.setBusy(true);
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -i -s -w 42"]);
	w.setBusy(false);
	w.setBusy(false);
	expect(f.live()).toBe(0);
	expect(w.status().awake).toBe(false);
	w.setBusy(true);
	expect(f.live()).toBe(1);
	expect(w.status().awake).toBe(true);
});

test("preventSleep off holds nothing; turning it on mid-task starts caffeinate", () => {
	const f = fake();
	const w = lock(f, { preventSleep: false });
	w.setBusy(true);
	expect(f.live()).toBe(0);
	w.setSettings({ ...DEFAULT_SETTINGS, preventSleep: true });
	expect(f.live()).toBe(1);
	w.setSettings({ ...DEFAULT_SETTINGS, preventSleep: false });
	expect(f.live()).toBe(0);
});

test("closed-display sleep is blocked via pmset and restored", async () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	await w.idle();
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: true });
	w.setBusy(false);
	await w.idle();
	expect(f.log.filter((l) => l.startsWith("run"))).toEqual(["run 1", "run 0"]);
	w.setBusy(true);
	await w.idle();
	w.dispose();
	expect(f.log.slice(-2)).toEqual(["kill", "runSync 0"]);
});

test("pmset without privileges surfaces a notice", async () => {
	const f = fake(1);
	const w = lock(f, { allowClosedDisplaySleep: false });
	const seen: unknown[] = [];
	w.subscribe((s) => seen.push(s));
	w.setBusy(true);
	await w.idle();
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: false, notice: PMSET_NOTICE });
	expect(seen.at(-1)).toEqual(w.status());
});

test("does nothing off macOS", () => {
	const f = fake();
	f.deps.platform = "linux";
	const w = lock(f);
	w.setBusy(true);
	expect(f.log).toEqual([]);
});
