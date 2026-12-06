// Per-session terminal: one login shell in a PTY per session id, started on first use and kept across client reconnects.

import { existsSync } from "node:fs";

/** Scrollback kept for replay to a client that (re)attaches. */
const SCROLLBACK_BYTES = 256 * 1024;
const MAX_INPUT = 1024 * 1024;
const MIN_SIZE = 2;
const MAX_SIZE = 1000;
/** Output chunks arriving within this window go out as one message. */
const FLUSH_MS = 5;

/** The shell to run: $SHELL, else zsh, else sh. -l so it reads the user's profile like a terminal app would. */
const defaultShell = () => [[process.env.SHELL, "/bin/zsh", "/bin/sh"].find((s) => s && existsSync(s)) ?? "/bin/sh", "-l"];

/** A positive integer size, clamped to a sane range. */
function size(v: unknown, what: string) {
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${what} must be a positive integer.`);
	return Math.min(MAX_SIZE, Math.max(MIN_SIZE, v));
}

interface Shell {
	proc: Bun.Subprocess;
	term: Bun.Terminal;
	decoder: TextDecoder;
	scrollback: string;
	/** Output decoded but not yet sent. */
	pending: string;
	timer?: ReturnType<typeof setTimeout>;
	killed: boolean;
}

export interface TerminalCallbacks {
	/** Output to send to the session's attached clients. */
	data: (id: string, data: string) => void;
	exit: (id: string, code: number | null, signal?: string) => void;
}

/** At most one shell per session id. Knows nothing about clients: the server decides who gets the callbacks' output. */
export class TerminalManager {
	private shells = new Map<string, Shell>();

	/** `shell`: argv to run instead of the default (tests). */
	constructor(private cb: TerminalCallbacks, private shell?: string[]) {}

	/** Starts the session's shell sized cols x rows unless one runs (then resizes it). Returns the scrollback to replay. */
	open(id: string, cwd: string, cols: unknown, rows: unknown): string {
		const c = size(cols, "cols");
		const r = size(rows, "rows");
		const running = this.shells.get(id);
		if (running) {
			running.term.resize(c, r);
			// Send output still batched to the clients already attached, so the new one gets it once, in the scrollback.
			this.flush(id, running);
			return running.scrollback;
		}
		const argv = this.shell ?? defaultShell();
		const sh: Shell = { proc: undefined as never, term: undefined as never, decoder: new TextDecoder(), scrollback: "", pending: "", killed: false };
		const proc = Bun.spawn(argv, {
			cwd,
			env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
			terminal: {
				cols: c,
				rows: r,
				data: (_t, bytes) => this.output(id, sh, sh.decoder.decode(bytes, { stream: true })),
			},
		});
		sh.proc = proc;
		sh.term = proc.terminal!;
		this.shells.set(id, sh);
		void proc.exited.then((code) => {
			// A newer shell may already have replaced this one (kill, then open).
			if (this.shells.get(id) !== sh) return;
			this.flush(id, sh);
			this.shells.delete(id);
			// Nothing may follow termExit: drop any output the closing PTY still delivers.
			sh.killed = true;
			sh.term.close();
			this.cb.exit(id, code, proc.signalCode ? String(proc.signalCode) : undefined);
		});
		return "";
	}

	input(id: string, data: unknown) {
		if (typeof data !== "string") throw new Error("data must be a string.");
		if (data.length > MAX_INPUT) throw new Error("Terminal input is too large.");
		this.shells.get(id)?.term.write(data);
	}

	resize(id: string, cols: unknown, rows: unknown) {
		const c = size(cols, "cols");
		const r = size(rows, "rows");
		this.shells.get(id)?.term.resize(c, r);
	}

	/** Kills the session's shell, if any, and reports its exit at once, so a termOpen right after (restart) starts a
	 *  fresh shell rather than attaching to the dying one. An interactive shell ignores SIGTERM, so it gets SIGHUP
	 *  (what closing a terminal window sends), and SIGKILL if it hangs on. */
	kill(id: string) {
		this.stop(id, false);
	}

	private stop(id: string, silent: boolean) {
		const sh = this.shells.get(id);
		if (!sh) return;
		if (silent) clearTimeout(sh.timer);
		else this.flush(id, sh);
		this.shells.delete(id);
		sh.killed = true;
		sh.proc.kill("SIGHUP");
		setTimeout(() => sh.proc.exitCode === null && sh.proc.signalCode === null && sh.proc.kill("SIGKILL"), 1000).unref();
		void sh.proc.exited.then(() => sh.term.close());
		if (!silent) this.cb.exit(id, null, "SIGHUP");
	}

	/** Replaces the session's shell with a fresh one, reporting no exit and dropping the old one's unsent output. */
	restart(id: string, cwd: string, cols: unknown, rows: unknown) {
		size(cols, "cols");
		size(rows, "rows");
		this.stop(id, true);
		this.open(id, cwd, cols, rows);
	}

	/** Kills the session's shell without reporting an exit (the session is gone). */
	dispose(id: string) {
		const sh = this.shells.get(id);
		if (!sh) return;
		this.shells.delete(id);
		clearTimeout(sh.timer);
		sh.killed = true;
		sh.proc.kill("SIGKILL");
		sh.term.close();
	}

	disposeAll() {
		for (const id of this.shells.keys()) this.dispose(id);
	}

	private output(id: string, sh: Shell, text: string) {
		if (!text || sh.killed) return;
		sh.scrollback = trim(sh.scrollback + text);
		sh.pending += text;
		sh.timer ??= setTimeout(() => this.flush(id, sh), FLUSH_MS);
	}

	private flush(id: string, sh: Shell) {
		clearTimeout(sh.timer);
		sh.timer = undefined;
		if (!sh.pending) return;
		const data = sh.pending;
		sh.pending = "";
		this.cb.data(id, data);
	}
}

/** Keeps roughly the last SCROLLBACK_BYTES, cutting after a newline so an escape sequence is less likely to be split. */
function trim(s: string) {
	if (s.length <= SCROLLBACK_BYTES) return s;
	const cut = s.length - SCROLLBACK_BYTES;
	const nl = s.indexOf("\n", cut);
	return s.slice(nl === -1 ? cut : nl + 1);
}
