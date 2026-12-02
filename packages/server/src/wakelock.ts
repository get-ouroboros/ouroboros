// Keeps the Mac awake while agents work, like Amphetamine: `caffeinate` while busy, and optionally
// `pmset disablesleep` (root, best-effort via `sudo -n`) so a closed lid doesn't sleep it either.

import type { GlobalSettings, WakeLockStatus } from "@zolbooo/ouroboros-protocol/types";

interface Child {
	kill(): void;
}

export interface WakeLockDeps {
	/** Starts a long-running process (caffeinate). */
	spawn(cmd: string[]): Child;
	/** Runs a command to completion; resolves to its exit code. */
	run(cmd: string[]): Promise<number>;
	/** Synchronous variant for process exit. */
	runSync(cmd: string[]): number;
	platform: string;
	pid: number;
}

export const defaultDeps = (): WakeLockDeps => ({
	spawn: (cmd) => Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
	run: async (cmd) => {
		try {
			return await Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
		} catch {
			return 127;
		}
	},
	runSync: (cmd) => {
		try {
			return Bun.spawnSync(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode;
		} catch {
			return 127;
		}
	},
	platform: process.platform,
	pid: process.pid,
});

export const PMSET_NOTICE =
	"Keeping the Mac awake with the display closed needs permission to run `sudo pmset` without a password; " +
	"the Mac may still sleep when the lid closes. Allow it with a sudoers rule for /usr/bin/pmset, or turn on \"Allow system sleep when display is closed\".";

const pmset = (on: boolean) => ["sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", on ? "1" : "0"];

export class WakeLock {
	private busy = false;
	private child?: Child;
	private lidBlocked = false;
	private notice?: string;
	private listeners = new Set<(s: WakeLockStatus) => void>();
	/** Serializes pmset calls so on/off can't interleave. */
	private chain = Promise.resolve();

	constructor(
		private settings: GlobalSettings,
		private deps: WakeLockDeps = defaultDeps(),
	) {}

	/** Whether agents are working; holds the Mac awake while true. */
	setBusy(busy: boolean) {
		if (busy === this.busy) return;
		this.busy = busy;
		this.apply();
	}

	setSettings(s: GlobalSettings) {
		this.settings = s;
		this.notice = undefined;
		this.apply();
	}

	status(): WakeLockStatus {
		return { awake: !!this.child, lidSleepBlocked: this.lidBlocked, ...(this.notice && { notice: this.notice }) };
	}

	subscribe(fn: (s: WakeLockStatus) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Settles pending pmset changes (tests). */
	idle() {
		return this.chain;
	}

	/** Drop everything now (process exit): kill caffeinate, re-enable lid sleep. */
	dispose() {
		this.busy = false;
		this.child?.kill();
		this.child = undefined;
		if (this.lidBlocked) {
			this.deps.runSync(pmset(false));
			this.lidBlocked = false;
		}
	}

	private emit() {
		const s = this.status();
		for (const l of this.listeners) l(s);
	}

	private apply() {
		if (this.deps.platform !== "darwin") return;
		const want = this.busy && this.settings.preventSleep;
		if (want && !this.child) {
			// -i: no idle sleep; -s: no system sleep on AC power; -w: exits with us even if we're killed.
			try {
				this.child = this.deps.spawn(["/usr/bin/caffeinate", "-i", "-s", "-w", String(this.deps.pid)]);
			} catch (e) {
				this.notice = `Could not start caffeinate: ${(e as Error).message}`;
			}
		} else if (!want && this.child) {
			this.child.kill();
			this.child = undefined;
		}
		const wantLid = want && !this.settings.allowClosedDisplaySleep;
		if (wantLid !== this.lidBlocked) {
			this.lidBlocked = wantLid; // optimistic, so repeat calls don't queue duplicates
			this.chain = this.chain.then(async () => {
				const code = await this.deps.run(pmset(wantLid));
				if (code !== 0 && wantLid) {
					this.lidBlocked = false;
					this.notice = PMSET_NOTICE;
				}
				this.emit();
			});
		}
		this.emit();
	}
}
