#!/usr/bin/env bun
// Entry point: parse flags, create the session, serve the web UI on 127.0.0.1.

import { createBackend, parseModelSpec } from "./backends/index.ts";
import { printBanner } from "./banner.ts";
import { CliError, HELP, parseCli, type CliConfig } from "./cli.ts";
import { loadHistory, loadSaved, newSessionId, resumeHint, SessionStore } from "./persist.ts";
import { startServer } from "./server.ts";
import { SettingsStore } from "./settings.ts";
import { WakeLock } from "./wakelock.ts";
import { ROLES, Session } from "./session.ts";
import { generateTitle } from "./title.ts";
import type { Role } from "./types.ts";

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
const resumeIds: Partial<Record<Role, string>> = {};
if (cfg.resume) {
	for (const role of ROLES) {
		const saved = cfg.resume.roles[role];
		if (!saved.sessionId) continue;
		if (cfg.resume.cwd !== cwd) console.warn(`ouroboros: --cwd differs from the saved session's; the ${role} starts a new conversation.`);
		else if (parseModelSpec(saved.spec).kind !== parseModelSpec(cfg[role].spec).kind)
			console.warn(`ouroboros: the ${role} now uses a different backend; it starts a new conversation.`);
		else resumeIds[role] = saved.sessionId;
	}
}

const store = new SessionStore({
	id: cfg.resume?.id ?? newSessionId(),
	cwd,
	rounds: cfg.rounds,
	finish: cfg.finish,
	yolo: cfg.yolo,
	roles: { builder: { ...cfg.builder, sessionId: resumeIds.builder }, simplifier: { ...cfg.simplifier, sessionId: resumeIds.simplifier } },
});
const safeSave = (fn: () => void) => {
	try {
		fn();
	} catch (e) {
		console.warn(`ouroboros: could not save the session: ${(e as Error).message}`);
	}
};
const printResumeHint = () => {
	if (store.started) console.log(resumeHint(store.id));
};

const resumed = ROLES.filter((r) => resumeIds[r]);
const session = new Session({
	create: (kind, { side, ...o }) => {
		if (side) return createBackend(kind, { ...o, cwd, readOnly: true, onNotice: (text) => console.warn(`ouroboros: ${text}`) });
		// Only the first backend made for a role continues the saved session.
		const resumeSessionId = resumeIds[o.role];
		delete resumeIds[o.role];
		return createBackend(kind, {
			...o,
			cwd,
			yolo: cfg.yolo,
			readOnly: o.role === "simplifier",
			resumeSessionId,
			onSessionId: (id) => safeSave(() => store.setSessionId(o.role, id)),
			onNotice: (text) => console.warn(`ouroboros: ${text}`),
		});
	},
	parseSpec: parseModelSpec,
	cwd,
	builder: cfg.builder,
	simplifier: cfg.simplifier,
	rounds: cfg.rounds,
	finish: cfg.finish,
	yolo: cfg.yolo,
	generateTitle,
	restore: cfg.resume ? loadHistory(cfg.resume.id) : undefined,
});
const savedHistory = () => ({ title: session.title, lastTask: session.lastTask, events: session.history() });
const flushHistory = () => safeSave(() => store.flushHistory());
const settings = new SettingsStore();
const wakeLock = new WakeLock(settings.get());
settings.subscribe((s) => wakeLock.setSettings(s));
process.on("exit", () => wakeLock.dispose());
session.subscribe((e) => {
	if (e.type === "state") wakeLock.setBusy(e.state.busy);
	if (e.type === "state") safeSave(() => store.update(e.state.roles, e.state.rounds, e.state.finish));
	store.scheduleHistory(savedHistory);
});
if (cfg.resume) {
	console.log(`Resuming session ${store.id}${resumed.length ? ` (${resumed.join(" and ")})` : ""}.`);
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
		session,
		port: p,
		settings,
		wakeLock,
		onFirstConnect: () => {
			if (task) session.startLoop(task).catch((e) => console.error(`ouroboros: ${(e as Error).message}`));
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
	await session.close();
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
	await session.close();
	flushHistory();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
