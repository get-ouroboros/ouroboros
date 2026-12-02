#!/usr/bin/env bun
// Entry point: parse flags, create the session, serve the web UI on 127.0.0.1.

import { createBackend, parseModelSpec } from "./backends/index.ts";
import { printBanner } from "./banner.ts";
import { CliError, HELP, parseCli, type CliConfig } from "./cli.ts";
import { loadHistory, loadSaved, newSessionId, resumeHint, type SavedHistory, SessionStore } from "./persist.ts";
import { startServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { SettingsStore } from "./settings.ts";
import { WakeLock } from "./wakelock.ts";
import { Session } from "./session.ts";
import { generateTitle } from "./title.ts";
import { AGENT_ROLES, type AgentRole } from "./types.ts";

function fail(msg: string): never {
	console.error(`ouroboros: ${msg}`);
	process.exit(2);
}

let cfg: CliConfig;
try {
	cfg = parseCli(Bun.argv.slice(2), (id) => loadSaved(id));
} catch (e) {
	if (e instanceof CliError) fail(e.message);
	throw e;
}
printBanner();
if (cfg.help) {
	console.log(HELP);
	process.exit(0);
}
const { cwd, task } = cfg;

// Backend sessions to continue, per role. A resumed role whose backend kind or cwd changed starts fresh.
const resumeIds: Partial<Record<AgentRole, string>> = {};
if (cfg.resume) {
	for (const role of AGENT_ROLES) {
		const saved = cfg.resume.roles[role];
		if (!saved?.sessionId) continue;
		if (cfg.resume.cwd !== cwd) console.warn(`ouroboros: --cwd differs from the saved session's; the ${role} starts a new conversation.`);
		else if (parseModelSpec(saved.spec).kind !== parseModelSpec(cfg[role].spec).kind)
			console.warn(`ouroboros: the ${role} now uses a different backend; it starts a new conversation.`);
		else resumeIds[role] = saved.sessionId;
	}
}

const safeSave = (fn: () => void) => {
	try {
		fn();
	} catch (e) {
		console.warn(`ouroboros: could not save the session: ${(e as Error).message}`);
	}
};
const onNotice = (text: string) => console.warn(`ouroboros: ${text}`);

/**
 * Builds a session with its saved-session store (written as it changes) and transcript saving. `resumeIds` are the
 * backend sessions to continue per role, `restore` the saved transcript; both only for the CLI's --resume.
 */
function buildSession(id: string, peers: () => string | undefined, resume: Partial<Record<AgentRole, string>> = {}, restore?: SavedHistory) {
	const store = new SessionStore({
		id,
		cwd,
		rounds: cfg.rounds,
		finish: cfg.finish,
		yolo: cfg.yolo,
		roles: { builder: { ...cfg.builder, sessionId: resume.builder }, simplifier: { ...cfg.simplifier, sessionId: resume.simplifier }, planner: { spec: cfg.planner.spec, effort: cfg.planner.effort, sessionId: resume.planner } },
	});
	const session = new Session({
		create: (kind, { side, ...o }) => {
			if (side) return createBackend(kind, { ...o, cwd, readOnly: true, onNotice });
			// Only the first backend made for a role continues the saved session.
			const resumeSessionId = resume[o.role];
			delete resume[o.role];
			return createBackend(kind, {
				...o,
				cwd,
				yolo: cfg.yolo,
				readOnly: o.role !== "builder",
				resumeSessionId,
				onSessionId: (sid) => safeSave(() => store.setSessionId(o.role, sid)),
				onNotice,
			});
		},
		parseSpec: parseModelSpec,
		cwd,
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
const settings = new SettingsStore();
const wakeLock = new WakeLock(settings.get());
settings.subscribe((s) => wakeLock.setSettings(s));
process.on("exit", () => wakeLock.dispose());
// Every session's store, including closed sessions', so all of them are flushed and listed on exit.
const stores = new Map<string, SessionStore>();
const sessions = new SessionManager(buildSession);
sessions.subscribe((e) => {
	if (e.type === "removed") safeSave(() => stores.get(e.id)?.flushHistory());
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});
const first = sessions.add(cfg.resume?.id ?? newSessionId(), (id, peers) => buildSession(id, peers, resumeIds, cfg.resume ? loadHistory(cfg.resume.id) : undefined));
const flushHistory = () => {
	for (const store of stores.values()) safeSave(() => store.flushHistory());
};
const printResumeHint = () => {
	for (const store of stores.values()) if (store.started) console.log(resumeHint(store.id));
};
if (cfg.resume) {
	console.log(`Resuming session ${first.id}${resumed.length ? ` (${resumed.join(" and ")})` : ""}.`);
}

// Crashes: say how to resume before exiting.
let crashed = false;
const crash = (e: unknown) => {
	if (crashed) process.exit(1);
	crashed = true;
	console.error(`ouroboros: crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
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
		onFirstConnect: () => {
			if (task) first.session.startLoop(task).catch((e) => console.error(`ouroboros: ${(e as Error).message}`));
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

console.log(`ouroboros is running in ${cwd}\nOpen ${server.url}\nPress Ctrl+C to quit.`);
if (cfg.open && process.platform === "darwin") Bun.spawn(["open", server.url], { stdout: "ignore", stderr: "ignore" });

let quitting = false;
async function quit() {
	if (quitting) {
		flushHistory();
		printResumeHint();
		process.exit(130);
	}
	quitting = true;
	console.log("\nShutting down…");
	server.stop();
	await sessions.closeAll();
	flushHistory();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
