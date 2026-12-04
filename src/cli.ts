// Command-line parsing, separate from index.ts so it can be tested.

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULTS, resolveWorkspace, type Effort, EFFORTS, FINISHES, type Finish, isValidId, isValidRounds, parseAgyEffort, parseModelSpec, isServerAddress, isValidPort, type ServerAddress, type SavedSession, type SavedWorkspace } from "@zolbooo/ouroboros-server";

export const DEFAULT_PORT = 4317;

export const HELP = `Usage: ouroboros [options] [task...]

Starts a local web UI for a builder agent and a simplifier agent. A task given
as arguments starts the builder loop as soon as the page connects.

Options:
  --builder-model <spec>       builder model (default ${DEFAULTS.builder.kind}:${DEFAULTS.builder.model})
  --builder-effort <level>     low|medium|high|xhigh|max (default ${DEFAULTS.builder.effort});
                               on agy, replaces the model id's effort suffix
  --simplifier-model <spec>    simplifier model (default ${DEFAULTS.simplifier.kind}:${DEFAULTS.simplifier.model})
  --simplifier-effort <level>  same, for the simplifier
  --planner-model <spec>       plan-mode planner model (default ${DEFAULTS.planner.kind}:${DEFAULTS.planner.model},
                               falling back to ${DEFAULTS.planner.fallbacks.join(", then ")} if unavailable)
  --planner-effort <level>     same, for the planner (default ${DEFAULTS.planner.effort})
  --rounds <n>                 review/apply rounds per loop (default ${DEFAULTS.rounds})
  --finish <commit|multi|pr|custom>  deliver a finished loop as a commit, atomic commits, a pull request, or as the task says (default ${DEFAULTS.finish})
  --cwd <dir>                  launch directory: the first session runs here, and folders inside it can be opened as workspaces
  --port <n>                   port on 127.0.0.1, reached via a random .localhost name (default ${DEFAULT_PORT}, or a free port if taken)
  --remote                     also serve the page to your tailnet over HTTPS via \`tailscale serve\` (for a phone); prints a QR code
  -r, --resume <id>            resume a saved workspace (every session of a launch: agents'
                               conversations, models, cwd and Loop on/off) or a single saved
                               session; the id is printed when ouroboros exits
  --yolo                       skip permission prompts
  --no-open                    don't open the browser
  -v, --version                print the version and exit
  -h, --help                   show this help

Model specs: claude:<id>, agy:<id>, or a bare id (gemini-* goes to agy, anything else to claude).
`;

export class CliError extends Error {}

export interface CliConfig {
	help: boolean;
	version: boolean;
	builder: { spec: string; effort?: Effort };
	simplifier: { spec: string; effort?: Effort };
	/** explicit: set by --planner-model, which turns off the default model's fallback chain. */
	planner: { spec: string; effort?: Effort; explicit?: boolean };
	rounds: number;
	finish: Finish;
	port: number;
	/** --port was given: don't fall back to a free port. */
	portExplicit: boolean;
	/** --remote: also serve the page to the tailnet through `tailscale serve`. */
	remote: boolean;
	/** The launch directory (workspace root). */
	cwd: string;
	/** The first session's directory: cwd, or a directory inside it when resuming a workspace session. */
	sessionCwd: string;
	yolo: boolean;
	open: boolean;
	task: string;
	/** Loop on/off the launch starts with: on, or the resumed session's saved value. */
	loopEnabled: boolean;
	/** The saved session being resumed (a resumed workspace's primary session). */
	resume?: SavedSession;
	/** The launch's workspace id: the resumed workspace's, else undefined (index.ts makes a new one). */
	workspace?: string;
	/** A resumed workspace's page address (host, port, token), reused so its URL stays the same. */
	server?: ServerAddress;
	/** A resumed workspace's other sessions. */
	resumeMore: SavedSession[];
	/** Problems with a resumed workspace's sessions that were skipped. */
	warnings: string[];
	/** Settings given by a flag: these win over a workspace's saved preferences. */
	flags: Partial<Record<"builder" | "simplifier" | "planner" | "rounds" | "finish", boolean>>;
}

/** Flags given explicitly override the resumed session's settings. */
export function parseCli(argv: string[], loadSaved: (id: string) => SavedSession, loadWorkspace: (id: string) => SavedWorkspace | undefined = () => undefined): CliConfig {
	let args;
	try {
		args = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				"builder-model": { type: "string" },
				"builder-effort": { type: "string" },
				"simplifier-model": { type: "string" },
				"simplifier-effort": { type: "string" },
				"planner-model": { type: "string" },
				"planner-effort": { type: "string" },
				rounds: { type: "string" },
				finish: { type: "string" },
				cwd: { type: "string" },
				port: { type: "string" },
				remote: { type: "boolean" },
				resume: { type: "string", short: "r" },
				yolo: { type: "boolean" },
				"no-open": { type: "boolean" },
				version: { type: "boolean", short: "v" },
				help: { type: "boolean", short: "h" },
			},
		});
	} catch (e) {
		throw new CliError(`${(e as Error).message}\n\n${HELP}`);
	}
	const { values: v, positionals } = args;
	const base = { builder: { spec: "" }, simplifier: { spec: "" }, planner: { spec: "" }, rounds: 0, finish: DEFAULTS.finish, port: 0, portExplicit: false, remote: false, cwd: "", sessionCwd: "", yolo: false, open: true, task: "", loopEnabled: true, resumeMore: [], warnings: [], flags: {} };
	if (v.help) return { ...base, help: true, version: false };
	if (v.version) return { ...base, help: false, version: true };

	let saved: SavedSession | undefined;
	let workspace: SavedWorkspace | undefined;
	const resumeMore: SavedSession[] = [];
	const warnings: string[] = [];
	if (v.resume !== undefined) {
		if (!isValidId(v.resume)) throw new CliError(`--resume: invalid session id "${v.resume}"`);
		try {
			// Not a workspace: a plain session id (sessions saved before workspaces had ids).
			workspace = loadWorkspace(v.resume);
			if (!workspace) saved = loadSaved(v.resume);
		} catch (e) {
			throw new CliError(`--resume: ${(e as Error).message}`);
		}
		for (const id of workspace?.sessions ?? []) {
			try {
				const s = loadSaved(id);
				if (!saved) saved = s;
				else resumeMore.push(s);
			} catch (e) {
				warnings.push(`skipped session ${id}: ${(e as Error).message}`);
			}
		}
		if (!saved) throw new CliError(`--resume: workspace "${v.resume}" has no sessions that can be resumed`);
	}

	const builderSpec = v["builder-model"] ?? saved?.roles.builder?.spec ?? `${DEFAULTS.builder.kind}:${DEFAULTS.builder.model}`;
	const plannerSpec = v["planner-model"] ?? saved?.roles.planner?.spec ?? `${DEFAULTS.planner.kind}:${DEFAULTS.planner.model}`;
	const simplifierSpec = v["simplifier-model"] ?? saved?.roles.simplifier?.spec ?? `${DEFAULTS.simplifier.kind}:${DEFAULTS.simplifier.model}`;

	/** Claude takes a separate effort; agy folds it into the model id's suffix, so the spec changes instead. */
	const effortFlag = (name: string, spec: string, value: string | undefined, fallback?: Effort): { spec: string; effort?: Effort } => {
		const { kind, model } = parseModelSpec(spec);
		if (value === undefined) return { spec, effort: kind === "claude" ? fallback : undefined };
		if (!EFFORTS.includes(value as Effort)) throw new CliError(`--${name} must be one of ${EFFORTS.join(", ")}`);
		if (kind === "claude") return { spec, effort: value as Effort };
		const parsed = parseAgyEffort(model);
		if (!parsed) throw new CliError(`--${name}: agy model "${model}" has no effort suffix to replace (e.g. gemini-4-neon-high)`);
		return { spec: `${kind}:${parsed.base}-${value}` };
	};
	const builder = effortFlag("builder-effort", builderSpec, v["builder-effort"], saved?.roles.builder?.effort ?? DEFAULTS.builder.effort);
	const simplifier = effortFlag("simplifier-effort", simplifierSpec, v["simplifier-effort"], saved?.roles.simplifier?.effort);
	const planner: CliConfig["planner"] = effortFlag("planner-effort", plannerSpec, v["planner-effort"], saved?.roles.planner ? saved.roles.planner.effort : DEFAULTS.planner.effort);
	if (v["planner-model"] !== undefined) planner.explicit = true;

	const rounds = Number(v.rounds ?? saved?.rounds ?? DEFAULTS.rounds);
	if (!isValidRounds(rounds)) throw new CliError("--rounds must be a whole number from 0 to 20");
	const finish = (v.finish ?? saved?.finish ?? DEFAULTS.finish) as Finish;
	if (!FINISHES.includes(finish)) throw new CliError(`--finish must be one of ${FINISHES.join(", ")}`);
	// An unusable saved address is ignored: the launch gets a fresh one.
	const address = isServerAddress(workspace?.server) ? workspace.server : undefined;
	const port = Number(v.port ?? address?.port ?? DEFAULT_PORT);
	if (!isValidPort(port)) throw new CliError("--port must be a port number");
	let cwd = resolve(v.cwd ?? saved?.cwd ?? process.cwd());
	let sessionCwd = cwd;
	// A resumed session reopens under its launch directory (--cwd, else the saved one) and keeps its own
	// directory, and its conversations, when that is inside it; otherwise it runs in the launch directory.
	const root = v.cwd ?? saved?.root;
	if (saved && typeof root === "string") {
		try {
			sessionCwd = resolveWorkspace(resolve(root), saved.cwd).cwd;
			cwd = resolve(root);
		} catch {}
	}
	if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new CliError(`--cwd ${cwd} is not a directory`);

	return {
		help: false,
		version: false,
		builder,
		simplifier,
		planner,
		rounds,
		finish,
		port,
		portExplicit: v.port !== undefined,
		remote: !!v.remote,
		cwd,
		sessionCwd,
		yolo: !!(v.yolo ?? saved?.yolo),
		open: !v["no-open"],
		task: positionals.join(" ").trim(),
		loopEnabled: saved?.loopEnabled !== false,
		resume: saved,
		workspace: workspace?.id,
		server: address,
		resumeMore,
		warnings,
		flags: {
			builder: v["builder-model"] !== undefined || v["builder-effort"] !== undefined,
			simplifier: v["simplifier-model"] !== undefined || v["simplifier-effort"] !== undefined,
			planner: v["planner-model"] !== undefined || v["planner-effort"] !== undefined,
			rounds: v.rounds !== undefined,
			finish: v.finish !== undefined,
		},
	};
}
