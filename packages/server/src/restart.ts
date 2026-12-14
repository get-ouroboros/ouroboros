// Restart and self-update orchestration of the application layer: the `restart`, `checkUpdate` and `installUpdate`
// requests, and the `restartable` message that tells pages whether to offer /restart.

import type { Updater } from "./update.ts";

export interface RestartOptions {
	updater?: Updater;
	/** See ServerOptions.onRestart. */
	onRestart?: () => Promise<() => unknown>;
	/** See ServerOptions.canRestart. */
	canRestart?: () => boolean;
	/** This process's id, sent with `restartable` so a page can tell a restart that kept the version. */
	boot: string;
}

/** Restart and update state of one app. */
export interface Restarter {
	/** Handles { type: "restart" } with onRestart: replies { type: "restarted" }, then restarts ~100 ms later. Refused
	 *  while the updater is installing an update. Undefined without `onRestart`. */
	requestRestart?: (reply: (msg: unknown) => void) => Promise<void>;
	/** Handles { type: "checkUpdate" }: refused once a restart is under way, like installUpdate. Undefined without `updater`. */
	checkUpdate?: () => Promise<void>;
	/** Handles { type: "installUpdate" }: refused once a restart is under way, which would relaunch mid-install. Undefined without `updater`. */
	installUpdate?: () => Promise<void>;
	/** The `restartable` message now: whether the page offers /restart (not while an update installs) and the downloaded
	 *  version a restart switches to. */
	restartableMsg(): string;
	/** The new `restartable` message when it differs from the last one asked for, else undefined (nothing to publish). */
	restartableChange(): string | undefined;
	/** Cancels a pending restart and refuses new ones. */
	stop(): void;
}

export function createRestarter({ updater, onRestart, canRestart, boot }: RestartOptions): Restarter {
	// One restart at a time: set from the request until onRestart rejects (so a failed build can be retried); a
	// successful one keeps it set, since the process is about to go. `stopped`: stop() cancels a pending restart.
	let restarting = false;
	let stopped = false;
	let restartTimer: ReturnType<typeof setTimeout> | undefined;
	const requestRestart = onRestart && (async (reply: (msg: unknown) => void) => {
		if (updater?.installing) return reply({ type: "restarted", error: "An update is being installed." });
		if (restarting) return reply({ type: "restarted", error: "Already restarting." });
		restarting = true;
		let restart: () => unknown;
		try {
			restart = await onRestart();
		} catch (e) {
			restarting = false;
			return reply({ type: "restarted", error: (e instanceof Error ? e.message || e.name : String(e)) || "Restart failed." });
		}
		if (stopped) return;
		// An install that began while onRestart ran would be cut short by relaunching the old executable.
		if (updater?.installing) {
			restarting = false;
			return reply({ type: "restarted", error: "An update is being installed." });
		}
		reply({ type: "restarted" });
		restartTimer = setTimeout(async () => {
			try {
				await restart();
			} catch (e) {
				console.error(e);
			}
		}, 100);
	});
	const restartableState = () => ({ available: (canRestart?.() ?? true) && !updater?.installing, version: updater?.get().downloaded });
	const restartableMsg = () => JSON.stringify({ type: "restartable", boot, ...restartableState() });
	let lastRestartable = restartableMsg();
	return {
		requestRestart,
		checkUpdate: updater && (() => {
			if (restarting) throw new Error("Already restarting.");
			return updater.check();
		}),
		installUpdate: updater && (() => {
			if (restarting) throw new Error("Already restarting.");
			return updater.install();
		}),
		restartableMsg,
		restartableChange() {
			const msg = restartableMsg();
			if (msg === lastRestartable) return undefined;
			lastRestartable = msg;
			return msg;
		},
		stop() {
			stopped = true;
			clearTimeout(restartTimer);
		},
	};
}
