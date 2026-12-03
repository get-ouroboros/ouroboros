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
	newSessionId,
	parseModelSpec,
	type SavedHistory,
	Session,
	SessionManager,
	SessionStore,
	SettingsStore,
	startServer,
	WakeLock,
} from "@zolbooo/ouroboros-server";
import { webDir } from "@zolbooo/ouroboros-web";
import { ACP_BACKENDS } from "@zolbooo/ouroboros-acp";
import { formatHelp, formatRunning, printBanner, printError, printResumeCommand, printStatus, printWarning, qrCode } from "./banner.ts";
import { CliError, HELP, parseCli, type CliConfig } from "./cli.ts";
import { VERSION } from "./version.ts";
import { findTailscale, startServe, tailscaleHostname } from "./tailscale.ts";

function fail(msg: string): never {
	printError(msg);
	process.exit(2);
}

let cfg: CliConfig;
try {
	cfg = parseCli(Bun.argv.slice(2), (id) => loadSaved(id));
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
let tailscale: { bin: string; hostname: string } | undefined;
if (cfg.remote) {
	try {
		const bin = findTailscale();
		tailscale = { bin, hostname: await tailscaleHostname(bin) };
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

const safeSave = (fn: () => void) => {
	try {
		fn();
	} catch (e) {
		printWarning(`could not save the session: ${(e as Error).message}`);
	}
};
const onNotice = printWarning;

/**
 * Builds a session with its saved-session store (written as it changes) and transcript saving. `dir` is its working directory (default: the launch directory). `resumeIds` are the
 * backend sessions to continue per role, `restore` the saved transcript; both only for the CLI's --resume.
 */
function buildSession(id: string, peers: () => string | undefined, dir = cwd, resume: Partial<Record<AgentRole, string>> = {}, restore?: SavedHistory) {
	const store = new SessionStore({
		id,
		cwd: dir,
		root: cwd,
		rounds: cfg.rounds,
		finish: cfg.finish,
		yolo: cfg.yolo,
		loopEnabled: settings.get().loopEnabled,
		roles: { builder: { ...cfg.builder, sessionId: resume.builder }, simplifier: { ...cfg.simplifier, sessionId: resume.simplifier }, planner: { spec: cfg.planner.spec, effort: cfg.planner.effort, sessionId: resume.planner } },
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
				onSessionId: (sid) => safeSave(() => store.setSessionId(o.role, sid)),
				onNotice,
				// A failed save throws, so the agent is told its feedback was not recorded.
				onFeedback: (report) => void feedback.add({ ...report, sessionId: id, cwd: dir }),
				listFeedback: () => feedback.list(),
			}, ACP_BACKENDS);
		},
		parseSpec: parseModelSpec,
		cwd: dir,
		builder: cfg.builder,
		simplifier: cfg.simplifier,
		planner: cfg.planner,
		rounds: cfg.rounds,
		finish: cfg.finish,
		yolo: cfg.yolo,
		generateTitle,
		restore,
		peers,
	});
	const savedHistory = () => ({ title: session.title, lastTask: session.lastTask, events: session.history() });
	session.subscribe((e) => {
		if (e.type === "state") safeSave(() => store.update({ ...e.state.roles, planner: e.state.planner }, e.state.rounds, e.state.finish));
		store.scheduleHistory(savedHistory);
	});
	stores.set(id, store);
	return session;
}

const resumed = AGENT_ROLES.filter((r) => resumeIds[r]);
const settings = new SettingsStore(undefined, { loopEnabled: cfg.loopEnabled });
const feedback = new FeedbackStore();
const wakeLock = new WakeLock(settings.get());
// Every session's store, including closed sessions', so all of them are flushed and listed on exit.
const stores = new Map<string, SessionStore>();
let awake = settings.get();
settings.subscribe((s) => {
	// Only keep-awake changes reach the wake lock; a Loop toggle would otherwise retry caffeinate and lid sleep.
	if (s.preventSleep !== awake.preventSleep || s.allowClosedDisplaySleep !== awake.allowClosedDisplaySleep) wakeLock.setSettings(s);
	awake = s;
	// Loop on/off belongs to the launch: every session's file carries it for --resume.
	for (const store of stores.values()) safeSave(() => store.setLoopEnabled(s.loopEnabled));
});
process.on("exit", () => wakeLock.dispose());
const sessions = new SessionManager(buildSession, newSessionId, cwd);
sessions.subscribe((e) => {
	if (e.type === "removed") safeSave(() => stores.get(e.id)?.flushHistory());
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});
const first = sessions.add(cfg.resume?.id ?? newSessionId(), (id, peers) => buildSession(id, peers, cfg.sessionCwd, resumeIds, cfg.resume ? loadHistory(cfg.resume.id) : undefined));
const flushHistory = () => {
	for (const store of stores.values()) safeSave(() => store.flushHistory());
};
const printResumeHint = () => {
	for (const store of stores.values()) if (store.started) printResumeCommand(store.id);
};
if (cfg.resume) {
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

const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
const serve = (p: number) =>
	startServer({
		sessions,
		port: p,
		settings,
		wakeLock,
		feedback,
		webDir,
		remote: tailscale && { hostname: tailscale.hostname },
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

let quitting = false;
let proxy: Awaited<ReturnType<typeof startServe>> | undefined;
if (tailscale) {
	try {
		proxy = await startServe(tailscale.bin, server.port, tailscale.hostname);
	} catch (e) {
		server.stop();
		await sessions.closeAll();
		printResumeHint();
		fail(`--remote: ${(e as Error).message}`);
	}
	process.on("exit", () => proxy?.stop());
	void proxy.exited.then(() => {
		if (!quitting) printWarning("tailscale serve exited; the Phone URL no longer works.");
	});
}

console.log(formatRunning(cwd, server.url, VERSION, server.remoteUrl ? { url: server.remoteUrl, qr: qrCode(server.remoteUrl) } : undefined));
if (cfg.open && process.platform === "darwin") Bun.spawn(["open", server.url], { stdout: "ignore", stderr: "ignore" });

async function quit() {
	if (quitting) {
		flushHistory();
		printResumeHint();
		process.exit(130);
	}
	quitting = true;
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
