import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS, type GlobalSettings } from "../src/settings.ts";
import { LID_NOTICE, WakeLock, type WakeLockDeps } from "../src/wakelock.ts";

function fake(lidResult: number | Error = 0) {
	const log: string[] = [];
	let live = 0;
	const timers: (() => void)[] = [];
	const deps: WakeLockDeps = {
		spawn: (cmd) => {
			log.push(`spawn ${cmd.join(" ")}`);
			live++;
			return { kill: () => (live--, log.push("kill")) };
		},
		setLidSleepDisabled: (disabled) => {
			log.push(`lid ${disabled ? 1 : 0}`);
			if (lidResult instanceof Error) throw lidResult;
			return lidResult;
		},
		every: (_ms, fn) => {
			timers.push(fn);
			return () => log.push("cancel");
		},
		platform: "darwin",
		pid: 42,
	};
	return { deps, log, timers, live: () => live };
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

test("closed-display sleep is blocked via IOPMrootDomain and restored", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -i -s -w 42", "lid 1"]);
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: true });
	w.setBusy(false);
	expect(f.log.slice(2)).toEqual(["kill", "cancel", "lid 0"]);
	expect(w.status()).toEqual({ awake: false, lidSleepBlocked: false });
	w.setBusy(true);
	w.dispose();
	expect(f.log.slice(-3)).toEqual(["kill", "cancel", "lid 0"]);
	expect(w.status().lidSleepBlocked).toBe(false);
});

for (const [name, result] of [
	["non-zero IOReturn", 0xe00002c1],
	["throw", new Error("dlopen failed")],
] as const) {
	test(`lid switch failure (${name}) surfaces a notice`, () => {
		const f = fake(result);
		const w = lock(f, { allowClosedDisplaySleep: false });
		const seen: unknown[] = [];
		w.subscribe((s) => seen.push(s));
		w.setBusy(true);
		expect(w.status()).toEqual({ awake: true, lidSleepBlocked: false, notice: LID_NOTICE });
		expect(seen.at(-1)).toEqual(w.status());
		expect(f.timers).toHaveLength(0);
		w.setBusy(false);
		expect(f.log.filter((l) => l.startsWith("lid"))).toEqual(["lid 1"]);
	});
}

test("re-asserts lid state while blocked, cancelled when idle", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	expect(f.timers).toHaveLength(1);
	f.timers[0]!();
	expect(f.log.filter((l) => l.startsWith("lid"))).toEqual(["lid 1", "lid 1"]);
	w.setBusy(false);
	expect(f.log).toContain("cancel");
});

test("toggling allowClosedDisplaySleep mid-task flips lid state without restarting caffeinate", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: true });
	w.setBusy(true);
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -i -s -w 42"]);
	w.setSettings({ ...DEFAULT_SETTINGS, allowClosedDisplaySleep: false });
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: true });
	w.setSettings({ ...DEFAULT_SETTINGS, allowClosedDisplaySleep: true });
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: false });
	expect(f.log.slice(1)).toEqual(["lid 1", "cancel", "lid 0"]);
	expect(f.live()).toBe(1);
});

test("does nothing off macOS", () => {
	const f = fake();
	f.deps.platform = "linux";
	const w = lock(f);
	w.setBusy(true);
	expect(f.log).toEqual([]);
});
