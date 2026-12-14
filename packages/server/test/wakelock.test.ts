import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS } from "@get-ouroboros/ouroboros-core";
import type { GlobalSettings } from "@get-ouroboros/ouroboros-protocol/types";
import { FileLidHolders, LID_NOTICE, WakeLock, type WakeLockDeps } from "../src/wakelock.ts";

function fake(lidResult: number | Error = 0) {
	const log: string[] = [];
	let live = 0;
	const timers: (() => void)[] = [];
	const others = { held: false };
	const holders: string[] = [];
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
		lidHolders: {
			claim: () => void holders.push("claim"),
			release: () => (holders.push("release"), others.held),
		},
		platform: "darwin",
		pid: 42,
	};
	return { deps, log, holders, others, timers, live: () => live };
}
const lock = (f: ReturnType<typeof fake>, s: Partial<GlobalSettings> = {}) => new WakeLock({ ...DEFAULT_SETTINGS, ...s }, f.deps);

test("one caffeinate while busy, stopped when idle again", () => {
	const f = fake();
	const w = lock(f);
	w.setBusy(true);
	w.setBusy(true);
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -d -i -s -w 42"]);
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
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -d -i -s -w 42", "lid 1"]);
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: true, displaySleepBlocked: true });
	w.setBusy(false);
	expect(f.log.slice(2)).toEqual(["kill", "cancel", "lid 0"]);
	expect(w.status()).toEqual({ awake: false, lidSleepBlocked: false, displaySleepBlocked: false });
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
		expect(w.status()).toEqual({ awake: true, lidSleepBlocked: false, displaySleepBlocked: true, notice: LID_NOTICE });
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
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -d -i -s -w 42"]);
	w.setSettings({ ...DEFAULT_SETTINGS, allowClosedDisplaySleep: false });
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: true, displaySleepBlocked: true });
	w.setSettings({ ...DEFAULT_SETTINGS, allowClosedDisplaySleep: true });
	expect(w.status()).toEqual({ awake: true, lidSleepBlocked: false, displaySleepBlocked: true });
	expect(f.log.slice(1)).toEqual(["lid 1", "cancel", "lid 0"]);
	expect(f.live()).toBe(1);
});

test("allowDisplaySleep omits -d", () => {
	const f = fake();
	const w = lock(f, { allowDisplaySleep: true });
	w.setBusy(true);
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -i -s -w 42"]);
	expect(w.status().displaySleepBlocked).toBe(false);
});

test("toggling allowDisplaySleep mid-task respawns caffeinate once", () => {
	const f = fake();
	const w = lock(f);
	w.setBusy(true);
	expect(w.status().displaySleepBlocked).toBe(true);
	w.setSettings({ ...DEFAULT_SETTINGS, allowDisplaySleep: true });
	expect(f.log).toEqual(["spawn /usr/bin/caffeinate -d -i -s -w 42", "kill", "spawn /usr/bin/caffeinate -i -s -w 42"]);
	expect(w.status().displaySleepBlocked).toBe(false);
	w.setSettings({ ...DEFAULT_SETTINGS, allowDisplaySleep: true });
	expect(f.live()).toBe(1);
	expect(f.log).toHaveLength(3);
	w.setBusy(false);
	expect(w.status().displaySleepBlocked).toBe(false);
});

test("setSettings without a keep-awake change keeps the notice, retries nothing and emits nothing", () => {
	const f = fake(1);
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	expect(w.status().notice).toBe(LID_NOTICE);
	const seen: unknown[] = [];
	w.subscribe((s) => seen.push(s));
	const logged = f.log.length;
	w.setSettings({ ...DEFAULT_SETTINGS, allowClosedDisplaySleep: false, checkUpdates: false } as GlobalSettings);
	expect(f.log).toHaveLength(logged);
	expect(seen).toEqual([]);
	expect(w.status().notice).toBe(LID_NOTICE);
});

test("does nothing off macOS", () => {
	const f = fake();
	f.deps.platform = "linux";
	const w = lock(f);
	w.setBusy(true);
	expect(f.log).toEqual([]);
});

test("releasing while another process holds the switch leaves lid sleep disabled", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	f.others.held = true;
	w.setBusy(false);
	expect(f.log).not.toContain("lid 0");
	expect(f.holders).toEqual(["claim", "release"]);
	expect(w.status().lidSleepBlocked).toBe(false);
});

test("the last holder to release restores lid sleep", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	w.setBusy(false);
	expect(f.log.at(-1)).toBe("lid 0");
});

test("dispose leaves the switch alone while another process holds it", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	f.others.held = true;
	w.dispose();
	expect(f.log).not.toContain("lid 0");
	expect(f.holders).toEqual(["claim", "release"]);
	expect(w.status().lidSleepBlocked).toBe(false);
});

test("the re-assert tick renews the claim", () => {
	const f = fake();
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	f.timers[0]!();
	expect(f.holders).toEqual(["claim", "claim"]);
});

test("a failed lid switch leaves no claim behind", () => {
	const f = fake(0xe00002c1);
	const w = lock(f, { allowClosedDisplaySleep: false });
	w.setBusy(true);
	expect(f.holders).toEqual(["claim", "release"]);
});

function holderDir(run: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "lid-holders-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("FileLidHolders claims <dir>/<pid> and removes it on release", () => {
	holderDir((root) => {
		const dir = join(root, "lid-holders");
		const h = new FileLidHolders(dir, 100, () => true);
		h.claim();
		expect(existsSync(join(dir, "100"))).toBe(true);
		expect(h.release()).toBe(false);
		expect(existsSync(join(dir, "100"))).toBe(false);
	});
});

test("FileLidHolders reports another fresh live holder and keeps its file", () => {
	holderDir((dir) => {
		writeFileSync(join(dir, "200"), "200");
		const h = new FileLidHolders(dir, 100, () => true);
		h.claim();
		expect(h.release()).toBe(true);
		expect(readdirSync(dir)).toEqual(["200"]);
	});
});

test("FileLidHolders drops dead and stale holders", () => {
	holderDir((dir) => {
		writeFileSync(join(dir, "200"), "200");
		expect(new FileLidHolders(dir, 100, () => false).release()).toBe(false);
		expect(existsSync(join(dir, "200"))).toBe(false);
		writeFileSync(join(dir, "300"), "300");
		const old = new Date(Date.now() - 60_000);
		utimesSync(join(dir, "300"), old, old);
		expect(new FileLidHolders(dir, 100, () => true).release()).toBe(false);
		expect(existsSync(join(dir, "300"))).toBe(false);
	});
});

test("FileLidHolders claim renews a claim's mtime", () => {
	holderDir((dir) => {
		const h = new FileLidHolders(dir, 100, () => true);
		h.claim();
		const old = new Date(Date.now() - 60_000);
		utimesSync(join(dir, "100"), old, old);
		h.claim();
		expect(new FileLidHolders(dir, 7, () => true).release()).toBe(true);
	});
});

test("FileLidHolders fails open when the directory is missing", () => {
	holderDir((dir) => {
		expect(new FileLidHolders(join(dir, "nope"), 100, () => true).release()).toBe(false);
	});
});
