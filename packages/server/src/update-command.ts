// A terminal "update" command for apps built on this package: checks with an Updater and, for a binary, installs the
// release, printing progress. The app builds the Updater (with a no-op `restart`, since the command just exits).

import type { UpdateStatus } from "@get-ouroboros/ouroboros-protocol/types";
import type { Updater } from "./update.ts";

export interface UpdateCommandOutput {
	/** Default: console.log. */
	info?(msg: string): void;
	/** Default: console.error. */
	error?(msg: string): void;
	/** Rewrites the current terminal line (a TTY download); default: stdout, `\r` + clear-line, ended with a newline.
	 *  A custom one is never sent a line ending: end the line yourself before the next info/error. */
	progress?(line: string): void;
}

export interface UpdateCommandOptions {
	/** Only report what is available; never install. */
	check?: boolean;
	/** The app's name, for messages ("ouroboros"). */
	name: string;
	out?: UpdateCommandOutput;
	/** Whether output is a terminal, so the download progress is one rewritten line (default: process.stdout.isTTY).
	 *  Ignored when `out.info` is custom without `out.progress`: the default line would bypass it. */
	isTTY?: boolean;
}

const mb = (n: number) => (n / 1e6).toFixed(1);

/** Runs the update command and resolves to the process exit code. 0: up to date, updated, or (--check / source
 *  checkout) reported; 1: the check or install failed, or the new version can't be installed automatically. */
export async function runUpdateCommand(updater: Pick<Updater, "check" | "get" | "install" | "subscribe">, opts: UpdateCommandOptions): Promise<number> {
	const info = opts.out?.info ?? ((m: string) => console.log(m));
	const error = opts.out?.error ?? ((m: string) => console.error(m));
	const tty = (opts.isTTY ?? !!process.stdout.isTTY) && (!!opts.out?.progress || !opts.out?.info);
	// A custom progress writer ends its own line (on the next info/error); the default one is closed with a newline.
	const progress = opts.out?.progress ?? ((line: string) => void process.stdout.write(`\r\x1b[K${line}`));
	const closeLine = opts.out?.progress ? () => {} : () => void process.stdout.write("\n");

	await updater.check();
	const status: UpdateStatus = updater.get();
	if (status.error) {
		error(status.error);
		return 1;
	}
	const { available } = status;
	const running = `${opts.name} v${status.current}`;
	if (!available) {
		info(`${running} is up to date.`);
		return 0;
	}
	if (status.mode === "source") {
		info(`${available.version} has new commits${available.hint ? `: ${available.hint}` : "."}`);
		return 0;
	}
	const to = `v${available.version}`;
	if (opts.check) {
		info(`${to} is available (you have v${status.current}).`);
		if (available.url) info(`Release: ${available.url}`);
		info(available.installable ? `To install it, run: ${opts.name} update` : (available.hint ?? "It can't be installed automatically."));
		return 0;
	}
	if (!available.installable) {
		info(`${to} is available (you have v${status.current}), but can't be installed automatically.`);
		if (available.hint) info(available.hint);
		return 1;
	}

	info(`Updating v${status.current} to ${to}…`);
	let phase = "";
	let lineOpen = false;
	const endLine = () => {
		if (lineOpen) closeLine();
		lineOpen = false;
	};
	const unsubscribe = updater.subscribe((s) => {
		const i = s.installing;
		if (!i) return;
		if (i.phase === "downloading") {
			if (tty) {
				const got = i.received ?? 0;
				progress(i.total ? `Downloading ${mb(got)} / ${mb(i.total)} MB (${Math.floor((got / i.total) * 100)}%)` : `Downloading ${mb(got)} MB`);
				lineOpen = true;
			} else if (phase !== "downloading") info("Downloading…");
		} else if (i.phase === "verifying" && phase !== "verifying") {
			endLine();
			info("Verifying and installing…");
		}
		phase = i.phase;
	});
	try {
		await updater.install();
	} catch (e) {
		endLine();
		error((e as Error).message);
		return 1;
	} finally {
		unsubscribe();
	}
	endLine();
	const err = updater.get().error;
	if (err) {
		error(err);
		return 1;
	}
	info(`Updated to ${to}. Restart any running ${opts.name} to use it.`);
	return 0;
}
