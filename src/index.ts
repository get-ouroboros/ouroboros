#!/usr/bin/env bun
// Entry point: parse flags, create the session, serve the web UI at a random <label>.localhost (bound to 127.0.0.1),
// and with --remote also to the tailnet through a foreground `tailscale serve`.

import {
	AGENT_ROLES,
	type AgentRole,
	createBackend,
	FeedbackStore,
	generateTitle,
	loadHistory,
	loadSaved,
	type ServerAddress,
	loadWorkspace,
	resolveWorkspace,
	newSessionId,
	parseModelSpec,
	type SavedHistory,
	Session,
	SessionManager,
	SessionStore,
	SettingsStore,
	startServer,
	WakeLock,
	saveWorkspace,
	type WorkspacePrefs,
	WorkspacePrefsStore,
	trackChoices,
} from "@zolbooo/ouroboros-server";
import { webDir } from "@zolbooo/ouroboros-web";
import { ACP_BACKENDS } from "@zolbooo/ouroboros-acp";
import { formatHelp, formatRunning, printBanner, printError, printResumeCommand, printStatus, printWarning, qrCode } from "./banner.ts";
import { CliError, HELP, parseCli, type CliConfig } from "./cli.ts";
import { VERSION } from "./version.ts";
import { findTailnet, type Tailnet, type TailnetProxy } from "./tailscale.ts";

function fail(msg: string): never {
	printError(msg);
	process.exit(2);
}

let cfg: CliConfig;
try {
	cfg = parseCli(Bun.argv.slice(2), (id) => loadSaved(id), (id) => loadWorkspace(id));
} catch (e) {
	if (e instanceof CliError) fail(e.message);
	throw e;
}
if (cfg.version) {
	console.log(`ouroboros ${VERSION}`);
	process.exit(0);
}
printBanner();
if (cfg.help) {
	console.log(formatHelp(HELP));
	process.exit(0);
}
// --remote: check Tailscale can serve HTTPS before starting anything.
let tailscale: Tailnet | undefined;
if (cfg.remote) {
	try {
		tailscale = await findTailnet();
	} catch (e) {
		fail(`--remote: ${(e as Error).message}`);
	}
}
const { cwd, task } = cfg;

// Backend sessions to continue, per role. A resumed role whose backend kind or cwd changed starts fresh.
const resumeIds: Partial<Record<AgentRole, string>> = {};
if (cfg.resume) {
	for (const role of AGENT_ROLES) {
		const saved = cfg.resume.roles[role];
		if (!saved?.sessionId) continue;
		if (cfg.resume.cwd !== cfg.sessionCwd) printWarning(`--cwd differs from the saved session's; the ${role} starts a new conversation.`);
		else if (parseModelSpec(saved.spec).kind !== parseModelSpec(cfg[role as "builder"].spec).kind)
			printWarning(`the ${role} now uses a different backend; it starts a new conversation.`);
		else resumeIds[role] = saved.sessionId;
	}
}

for (const w of cfg.warnings) printWarning(`--resume: ${w}`);

const safeSave = (fn: () => void) => {
	try {
		fn();
	} catch (e) {
		printWarning(`could not save the session: ${(e as Error).message}`);
	}
};
const onNotice = printWarning;

/** A session's models, efforts, rounds and finish mode: the launch's flags, or a resumed workspace session's saved ones. */
type SessionSettings = Pick<CliConfig, "builder" | "simplifier" | "planner" | "rounds" | "finish">;

/** A session's starting settings from `saved` (a resumed session's own, or its directory's preferences), except
 *  those given by a flag in `flags`, which keep the launch's value. */
function settingsFrom(saved: WorkspacePrefs, flags: CliConfig["flags"] = {}): SessionSettings {
	const role = (r: "builder" | "simplifier") => {
		const s = saved.roles?.[r];
		return !flags[r] && s ? { spec: s.spec, effort: s.effort } : cfg[r];
	};
	const p = saved.roles?.planner;
	return {
		builder: role("builder"),
		simplifier: role("simplifier"),
		// The default planner keeps its fallback chain; another saved model doesn't.
		planner: !flags.planner && p ? { spec: p.spec, effort: p.effort, explicit: p.spec === cfg.planner.spec ? cfg.planner.explicit : true } : cfg.planner,
		rounds: !flags.rounds && saved.rounds !== undefined ? saved.rounds : cfg.rounds,
		finish: !flags.finish && saved.finish !== undefined ? saved.finish : cfg.finish,
	};
}

const workspacePrefs = new WorkspacePrefsStore();

/**
 * Builds a session with its saved-session store (written as it changes) and transcript saving. `dir` is its working directory (default: the launch directory). `resumeIds` are the
 * backend sessions to continue per role, `restore` the saved transcript; both only for the CLI's --resume. `opts` are its models and loop settings (default: its directory's saved preferences, with the launch's flags winning).
 */
function buildSession(id: string, peers: () => string | undefined, dir = cwd, resume: Partial<Record<AgentRole, string>> = {}, restore?: SavedHistory, opts: SessionSettings = settingsFrom(workspacePrefs.get(dir), cfg.flags), fork = false) {
	const saved = fork ? {} : resume;
	const store = new SessionStore({
		id,
		cwd: dir,
		root: cwd,
		rounds: opts.rounds,
		finish: opts.finish,
		yolo: cfg.yolo,
		loopEnabled: settings.get().loopEnabled,
		// A fork's resume ids are the source's conversations: its own ids are saved once its forks start.
		roles: { builder: { ...opts.builder, sessionId: saved.builder }, simplifier: { ...opts.simplifier, sessionId: saved.simplifier }, planner: { spec: opts.planner.spec, effort: opts.planner.effort, sessionId: saved.planner } },
	});
	const session = new Session({
		create: (kind, { side, ...o }) => {
			if (side) return createBackend(kind, { ...o, cwd: dir, readOnly: true, side, onNotice }, ACP_BACKENDS);
			// Only the first backend made for a role continues the saved session.
			const resumeSessionId = resume[o.role];
			delete resume[o.role];
			return createBackend(kind, {
				...o,
				cwd: dir,
				yolo: cfg.yolo,
				readOnly: o.role !== "builder",
				resumeSessionId,
				forkSession: fork,
				onSessionId: (sid) => safeSave(() => {
					store.setSessionId(o.role, sid);
					saveWorkspaceFile();
				}),
				onNotice,
				// A failed save throws, so the agent is told its feedback was not recorded.
				onFeedback: (report) => void feedback.add({ ...report, sessionId: id, cwd: dir }),
				listFeedback: () => feedback.list(),
			}, ACP_BACKENDS);
		},
		parseSpec: parseModelSpec,
		cwd: dir,
		builder: opts.builder,
		simplifier: opts.simplifier,
		planner: opts.planner,
		rounds: opts.rounds,
		finish: opts.finish,
		yolo: cfg.yolo,
		generateTitle,
		restore,
		peers,
	});
	const savedHistory = () => ({ title: session.title, lastTask: session.lastTask, events: session.history() });
	// Model, loop and plan choices the user changes become the workspace's preferences for its next sessions.
	trackChoices(session, store, (prefs) => workspacePrefs.update(dir, prefs), safeSave);
	session.subscribe(() => store.scheduleHistory(savedHistory));
	stores.set(id, store);
	return session;
}

const resumed = AGENT_ROLES.filter((r) => resumeIds[r]);
// Loop on/off: a resumed session's saved value, else the launch directory's last one.
const settings = new SettingsStore(undefined, { loopEnabled: cfg.resume ? cfg.loopEnabled : (workspacePrefs.get(cfg.sessionCwd).loopEnabled ?? cfg.loopEnabled) });
const feedback = new FeedbackStore();
const wakeLock = new WakeLock(settings.get());
// Every session's store, including closed sessions', so all of them are flushed on exit.
const stores = new Map<string, SessionStore>();
// The launch's one resume id: a resumed workspace keeps its id, so exiting again prints the same command.
const workspaceId = cfg.workspace ?? newSessionId();
// The page's address, saved with the workspace so --resume reopens the same URL.
let serverAddress: ServerAddress | undefined;
let awake = settings.get();
settings.subscribe((s) => {
	// Only keep-awake changes reach the wake lock; a Loop toggle would otherwise retry caffeinate and lid sleep.
	if (s.preventSleep !== awake.preventSleep || s.allowClosedDisplaySleep !== awake.allowClosedDisplaySleep) wakeLock.setSettings(s);
	awake = s;
	// Loop on/off belongs to the launch: every session's file carries it for --resume.
	for (const store of stores.values()) safeSave(() => store.setLoopEnabled(s.loopEnabled));
});
process.on("exit", () => wakeLock.dispose());
const sessions = new SessionManager(
	(id, peers, dir, fork) =>
		fork
			? buildSession(id, peers, dir, fork.resume, fork.restore, settingsFrom(fork), true)
			: buildSession(id, peers, dir),
	newSessionId,
	cwd,
);
// The open sessions that have started, primary first (closed sessions are no longer in the manager).
const workspaceSessions = () => sessions.all().map((e) => e.id).filter((id) => stores.get(id)?.started);
const saveWorkspaceFile = () =>
	safeSave(() => {
		const ids = workspaceSessions();
		if (ids.length) saveWorkspace(workspaceId, ids, undefined, serverAddress);
	});
sessions.subscribe((e) => {
	if (e.type === "removed") {
		safeSave(() => stores.get(e.id)?.flushHistory());
		// A session the user closed is no longer part of the workspace.
		saveWorkspaceFile();
	}
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});
const first = sessions.add(cfg.resume?.id ?? newSessionId(), (id, peers) => buildSession(id, peers, cfg.sessionCwd, resumeIds, cfg.resume ? loadHistory(cfg.resume.id) : undefined, cfg.resume ? cfg : undefined));
// A resumed workspace's other sessions, each with its own saved models and conversations.
for (const saved of cfg.resumeMore) {
	try {
		const dir = resolveWorkspace(cwd, saved.cwd).cwd;
		const opts = settingsFrom(saved);
		const ids: Partial<Record<AgentRole, string>> = {};
		for (const role of AGENT_ROLES) {
			const sid = saved.roles[role]?.sessionId;
			if (!sid) continue;
			if (saved.cwd !== dir) printWarning(`session ${saved.id}'s directory moved; its ${role} starts a new conversation.`);
			else ids[role] = sid;
		}
		sessions.add(saved.id, (id, peers) => buildSession(id, peers, dir, ids, loadHistory(saved.id), opts));
	} catch (e) {
		printWarning(`--resume: skipped session ${saved.id}: ${(e as Error).message}`);
	}
}
const flushHistory = () => {
	for (const store of stores.values()) safeSave(() => store.flushHistory());
	saveWorkspaceFile();
};
const printResumeHint = () => {
	const n = workspaceSessions().length;
	if (n) printResumeCommand(workspaceId, n);
};
if (cfg.workspace) {
	printStatus(`Resuming workspace ${workspaceId} (${sessions.all().length} session${sessions.all().length === 1 ? "" : "s"}).`);
} else if (cfg.resume) {
	printStatus(`Resuming session ${first.id}${resumed.length ? ` (${resumed.join(" and ")})` : ""}.`);
}

// Crashes: say how to resume before exiting.
let crashed = false;
const crash = (e: unknown) => {
	if (crashed) process.exit(1);
	crashed = true;
	printError(`crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
	flushHistory();
	printResumeHint();
	process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

let quitting = false;
let proxy: TailnetProxy | undefined;
let enabling: Promise<string> | undefined;
process.on("exit", () => proxy?.stop());
const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
const serve = (p: number) =>
	startServer({
		sessions,
		version: VERSION,
		port: p,
		host: cfg.server?.host,
		token: cfg.server?.token,
		settings,
		wakeLock,
		feedback,
		webDir,
		workspacePrefs,
		onEnableRemote: () => enableRemote(),
		onFirstConnect: () => {
			if (task) first.session.startLoop(task).catch((e) => printError((e as Error).message));
		},
	});

let server: ReturnType<typeof startServer>;
try {
	try {
		server = serve(cfg.port);
	} catch (e) {
		// Without --port, fall back to any free port rather than failing.
		if (cfg.portExplicit || !isPortTaken(e)) throw e;
		server = serve(0);
	}
} catch (e) {
	await sessions.closeAll();
	printResumeHint();
	fail(isPortTaken(e) ? `port ${cfg.port} is already in use; pick another with --port` : (e as Error).message);
}

serverAddress = { host: server.host, port: server.port, token: server.token };
saveWorkspaceFile();

// Whether the r/b/c key presses are handled (stdin is a terminal); the banner lists them only then.
const keys = process.stdin.isTTY === true;
const printRunning = (remote?: { url: string; qr?: string }) => console.log(formatRunning(cwd, server.url, VERSION, keys, remote));

/** --remote at startup, or /rc from the page: serve the page on the tailnet and print the Phone URL. Resolves to
 *  that URL; rejects with why it can't. Concurrent calls share one attempt. */
function enableRemote(ts?: Tailnet): Promise<string> {
	if (proxy) return Promise.resolve(server.remoteUrl!);
	enabling ??= (async () => {
		ts ??= await findTailnet();
		server.enableRemote(ts.hostname);
		const p = await ts.serve(server.port);
		proxy = p;
		server.setRemoteLive(true);
		void p.exited.then(() => {
			if (proxy === p) {
				proxy = undefined;
				server.setRemoteLive(false);
			}
			if (!quitting) printWarning("tailscale serve exited; the Phone URL no longer works.");
		});
		const url = server.remoteUrl!;
		printRunning({ url, qr: qrCode(url) });
		return url;
	})().finally(() => {
		enabling = undefined;
	});
	return enabling;
}

if (tailscale) {
	try {
		await enableRemote(tailscale);
	} catch (e) {
		server.stop();
		await sessions.closeAll();
		printResumeHint();
		fail(`--remote: ${(e as Error).message}`);
	}
} else printRunning();
const openBrowser = () => {
	const cmd = process.platform === "darwin" ? ["open"] : ["xdg-open"];
	try {
		Bun.spawn([...cmd, server.url], { stdout: "ignore", stderr: "ignore" });
	} catch (e) {
		printWarning(`couldn't open the browser: ${(e as Error).message}`);
	}
};
async function copyUrl() {
	const phone = proxy ? server.remoteUrl : undefined;
	const url = phone ?? server.url;
	const cmd = process.platform === "darwin" ? ["pbcopy"] : ["xclip", "-selection", "clipboard"];
	try {
		const p = Bun.spawn(cmd, { stdin: Buffer.from(url), stdout: "ignore", stderr: "ignore" });
		if ((await p.exited) !== 0) throw new Error(`${cmd[0]} failed`);
		printStatus(`Copied ${phone ? "the Phone URL" : "the URL"} to the clipboard.`);
	} catch (e) {
		printWarning(`couldn't copy the URL: ${(e as Error).message}`);
	}
}
if (cfg.open) openBrowser();

// Key presses: r remote control, b open in browser, c copy the URL. Raw mode swallows Ctrl+C, so it quits here.
if (keys) {
	process.stdin.setRawMode(true);
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (data: string) => {
		for (const key of data.toLowerCase()) {
			if (key === "\x03" || key === "\x04") void quit();
			else if (quitting) continue;
			else if (key === "b") openBrowser();
			else if (key === "c") void copyUrl();
			else if (key === "r") {
				if (proxy) printStatus("Remote control is already on.");
				else {
					printStatus("Turning on remote control…");
					enableRemote().catch((e) => printWarning(`remote control: ${(e as Error).message}`));
				}
			}
		}
	});
	process.stdin.resume();
}

async function quit() {
	if (quitting) {
		flushHistory();
		printResumeHint();
		process.exit(130);
	}
	quitting = true;
	if (keys) process.stdin.setRawMode(false);
	console.log();
	printStatus("Shutting down…");
	server.stop();
	proxy?.stop();
	await sessions.closeAll();
	flushHistory();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
