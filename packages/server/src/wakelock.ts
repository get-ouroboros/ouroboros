// Keeps the Mac awake while agents work, like Amphetamine: `caffeinate` while busy (with -d, unless display sleep is
// allowed, so the display stays on and the screensaver doesn't start), and optionally the IOPMrootDomain
// clamshell-sleep switch so a closed lid doesn't sleep it either. That switch needs no root: it's the same
// unprivileged IOKit user-client call Amphetamine makes. That switch is one system-wide boolean, so processes sharing
// it register in a holder directory and only the last one out restores it.

import { dlopen, FFIType } from "bun:ffi";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GlobalSettings, WakeLockStatus } from "@get-ouroboros/ouroboros-protocol/types";
import { appHome } from "@get-ouroboros/ouroboros-core";

/** The settings the wake lock follows (GlobalSettings and Settings both satisfy it). */
export type WakeLockSettings = Pick<GlobalSettings, "preventSleep" | "allowDisplaySleep" | "allowClosedDisplaySleep">;

interface Child {
	kill(): void;
}

export interface WakeLockDeps {
	/** Starts a long-running process (caffeinate). */
	spawn(cmd: string[]): Child;
	/** Disables (true) or restores (false) sleep on lid close; returns an IOReturn (0 = success). May throw. */
	setLidSleepDisabled(disabled: boolean): number;
	/** Calls fn every ms milliseconds; returns a cancel function. */
	every(ms: number, fn: () => void): () => void;
	/** The processes sharing the system-wide lid switch. */
	lidHolders: LidHolders;
	platform: string;
	pid: number;
}

/** The processes that hold the lid switch, so one going idle doesn't re-enable lid sleep under another. */
export interface LidHolders {
	/** Registers this process as a holder, or renews its claim (recreating it if another process dropped it as stale). */
	claim(): void;
	/** Drops this process's claim; true when another live process still holds the switch. */
	release(): boolean;
}

/** A holder's claim older than this is stale (a crashed holder whose pid was reused). */
const HOLDER_STALE_MS = 30_000;

const pidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** Holders as files `<dir>/<pid>`, shared between ouroboros processes. Every file error is swallowed (fail open). */
export class FileLidHolders implements LidHolders {
	constructor(
		private dir: string,
		private pid: number,
		private isAlive: (pid: number) => boolean = pidAlive,
	) {}

	claim() {
		try {
			mkdirSync(this.dir, { recursive: true });
			writeFileSync(join(this.dir, String(this.pid)), String(this.pid));
		} catch {}
	}

	release(): boolean {
		try {
			unlinkSync(join(this.dir, String(this.pid)));
		} catch {}
		let others = false;
		try {
			for (const name of readdirSync(this.dir)) {
				const pid = Number(name);
				if (!Number.isInteger(pid) || pid <= 0 || pid === this.pid) continue;
				const file = join(this.dir, name);
				try {
					if (this.isAlive(pid) && Date.now() - statSync(file).mtimeMs <= HOLDER_STALE_MS) others = true;
					else unlinkSync(file);
				} catch {}
			}
		} catch {}
		return others;
	}
}

/** IOPMrootDomain user-client selector, from XNU iokit/IOKit/pwr_mgt/IOPMLibDefs.h. */
const kPMSetClamshellSleepState = 12;

function openRootDomain(): (disabled: boolean) => number {
	const sys = dlopen("/usr/lib/libSystem.B.dylib", { mach_task_self: { args: [], returns: FFIType.u32 } });
	const io = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", {
		IOServiceMatching: { args: [FFIType.ptr], returns: FFIType.ptr },
		IOServiceGetMatchingService: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.u32 },
		IOServiceOpen: { args: [FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		IOConnectCallScalarMethod: {
			args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
		IOObjectRelease: { args: [FFIType.u32], returns: FFIType.i32 },
	});
	// IOServiceGetMatchingService consumes the matching dictionary.
	const service = io.symbols.IOServiceGetMatchingService(0, io.symbols.IOServiceMatching(Buffer.from("IOPMrootDomain\0")));
	if (!service) throw new Error("IOPMrootDomain not found");
	const conn = new Uint32Array(1);
	const kr = io.symbols.IOServiceOpen(service, sys.symbols.mach_task_self(), 0, conn);
	io.symbols.IOObjectRelease(service);
	if (kr !== 0) throw new Error(`IOServiceOpen failed (0x${(kr >>> 0).toString(16)})`);
	const input = new BigUint64Array(1);
	return (disabled) => {
		input[0] = disabled ? 1n : 0n;
		return io.symbols.IOConnectCallScalarMethod(conn[0]!, kPMSetClamshellSleepState, input, 1, null, null);
	};
}

export const defaultDeps = (): WakeLockDeps => {
	let setter: ((disabled: boolean) => number) | undefined;
	return {
		spawn: (cmd) => Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
		setLidSleepDisabled: (disabled) => (setter ??= openRootDomain())(disabled),
		every: (ms, fn) => {
			const t = setInterval(fn, ms);
			t.unref();
			return () => clearInterval(t);
		},
		lidHolders: new FileLidHolders(join(appHome(), "lid-holders"), process.pid),
		platform: process.platform,
		pid: process.pid,
	};
};

export const LID_NOTICE = "Could not keep the Mac awake with the display closed; it may still sleep when the lid closes.";

const REASSERT_MS = 10_000;

const KEYS = ["preventSleep", "allowDisplaySleep", "allowClosedDisplaySleep"] as const satisfies readonly (keyof WakeLockSettings)[];
/** Just the wake-lock fields, so a caller can pass all its settings. */
const own = (s: WakeLockSettings): WakeLockSettings => ({ preventSleep: s.preventSleep, allowDisplaySleep: s.allowDisplaySleep, allowClosedDisplaySleep: s.allowClosedDisplaySleep });

export class WakeLock {
	private busy = false;
	private child?: Child;
	/** Whether the running caffeinate was started with -d. */
	private childHoldsDisplay = false;
	private lidBlocked = false;
	private notice?: string;
	private cancelReassert?: () => void;
	private listeners = new Set<(s: WakeLockStatus) => void>();

	private settings: WakeLockSettings;

	constructor(
		settings: WakeLockSettings,
		private deps: WakeLockDeps = defaultDeps(),
	) {
		this.settings = own(settings);
	}

	/** Whether agents are working; holds the Mac awake while true. */
	setBusy(busy: boolean) {
		if (busy === this.busy) return;
		this.busy = busy;
		this.apply();
	}

	/** Follows changed keep-awake settings; other changes are ignored, so they don't retry caffeinate or lid sleep. */
	setSettings(s: WakeLockSettings) {
		if (KEYS.every((k) => s[k] === this.settings[k])) return;
		this.settings = own(s);
		this.notice = undefined;
		this.apply();
	}

	status(): WakeLockStatus {
		return { awake: !!this.child, lidSleepBlocked: this.lidBlocked, displaySleepBlocked: !!this.child && this.childHoldsDisplay, ...(this.notice && { notice: this.notice }) };
	}

	subscribe(fn: (s: WakeLockStatus) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Drop everything now (process exit): kill caffeinate, re-enable lid sleep. */
	dispose() {
		this.busy = false;
		this.child?.kill();
		this.child = undefined;
		if (this.lidBlocked) this.releaseLid();
	}

	private emit() {
		const s = this.status();
		for (const l of this.listeners) l(s);
	}

	private releaseLid() {
		this.cancelReassert?.();
		this.cancelReassert = undefined;
		// The switch is system-wide: leave it set while another process still holds it.
		if (!this.deps.lidHolders.release()) this.setLid(false);
		this.lidBlocked = false;
	}

	private setLid(disabled: boolean): boolean {
		try {
			return this.deps.setLidSleepDisabled(disabled) === 0;
		} catch {
			return false;
		}
	}

	private apply() {
		if (this.deps.platform !== "darwin") return;
		const want = this.busy && this.settings.preventSleep;
		const holdDisplay = !this.settings.allowDisplaySleep;
		// Order: caffeinate starts before lid sleep is disabled, and is killed before it's restored.
		// A running caffeinate whose -d flag no longer matches the setting is replaced.
		if (this.child && (!want || this.childHoldsDisplay !== holdDisplay)) {
			this.child.kill();
			this.child = undefined;
		}
		if (want && !this.child) {
			// -d: no display sleep (keeps the screensaver off); -i: no idle sleep; -s: no system sleep on AC power;
			// -w: exits with us even if we're killed.
			try {
				this.child = this.deps.spawn(["/usr/bin/caffeinate", ...(holdDisplay ? ["-d"] : []), "-i", "-s", "-w", String(this.deps.pid)]);
				this.childHoldsDisplay = holdDisplay;
			} catch (e) {
				this.notice = `Could not start caffeinate: ${(e as Error).message}`;
			}
		}
		const wantLid = want && !this.settings.allowClosedDisplaySleep;
		if (wantLid !== this.lidBlocked) {
			if (wantLid) {
				this.deps.lidHolders.claim();
				if (this.setLid(true)) {
					this.lidBlocked = true;
					// Something else (another app, pmset) may flip it back; keep re-asserting while we hold it.
					this.cancelReassert = this.deps.every(REASSERT_MS, () => {
						this.deps.lidHolders.claim();
						this.setLid(true);
					});
				} else {
					this.deps.lidHolders.release();
					this.notice = LID_NOTICE;
				}
			} else {
				this.releaseLid();
			}
		}
		this.emit();
	}
}
