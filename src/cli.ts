// Command-line parsing, separate from index.ts so it can be tested.

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveWorkspace, isValidId, parseModelSpec, type SavedSession, type SavedWorkspace } from "@get-ouroboros/ouroboros-core";
import { DEFAULTS, type Effort, EFFORTS, FINISHES, type Finish, isValidImplementerModel, type ImplementerSettings, isValidRounds, parseAgyEffort } from "@get-ouroboros/ouroboros-protocol";
import { isServerAddress, isValidPort, type ServerAddress } from "@get-ouroboros/ouroboros-server";

export const DEFAULT_PORT = 4317;

export const HELP = `Usage: ouroboros [rc|remote-control|update|resume] [options] [task...]

Starts a local web UI for a builder agent and a simplifier agent. A task given
as arguments starts the builder loop as soon as the page connects.

Commands:
  rc, remote-control           also serve the page to your tailnet over HTTPS via \`tailscale serve\` (for a phone); prints a QR code
  resume [id]                  list saved sessions (newest first, with when each was last used) and pick one to resume; with an id, same as --resume <id>
  update                       download and install the latest release (a source checkout reports new upstream commits); with --check, only check

Options:
  --builder-model <spec>       builder model (default ${DEFAULTS.builder.kind}:${DEFAULTS.builder.model})
  --builder-effort <level>     low|medium|high|xhigh|max (default ${DEFAULTS.builder.effort});
                               on agy, replaces the model id's effort suffix
  --simplifier-model <spec>    simplifier model (default ${DEFAULTS.simplifier.kind}:${DEFAULTS.simplifier.model})
  --simplifier-effort <level>  same, for the simplifier
  --implementer-model <model>  model of the builder's implementer subagents: sonnet, opus, haiku, fable, inherit or a Claude model id (default ${DEFAULTS.implementer.model})
  --implementer-effort <level> effort of the implementer subagents (default ${DEFAULTS.implementer.effort})
  --rounds <n>                 review/apply rounds per loop (default ${DEFAULTS.rounds})
  --finish <multi|pr|custom>   deliver a finished loop as atomic commits, a pull request, or as the task says (default ${DEFAULTS.finish})
  --cwd <dir>                  launch directory: the first session runs here, and folders inside it can be opened as workspaces
  --port <n>                   port on 127.0.0.1, reached via a random .localhost name (default ${DEFAULT_PORT}, or a free port if taken)
  -r, --resume <id>            resume a saved workspace (every session of a launch: agents'
                               conversations, models, cwd and Loop on/off) or a single saved
                               session; the id is printed when ouroboros exits
  --all                        with resume: list sessions from every directory, not just this one
  --yolo                       skip permission prompts
  --open                       open the browser at startup
  --check                      with update: only check for a new version, don't install it
  -v, --version                print the version and exit
  -h, --help                   show this help

Model specs: claude:<id>, agy:<id>, opencode:<provider>/<model> (Gemini through OpenCode, e.g. opencode:google-ai-plan/gemini-4-neon-high),
or a bare id (gemini-* goes to agy, anything else to claude).
`;

export class CliError extends Error {}

const OPTIONS = {
	"builder-model": { type: "string" },
	"builder-effort": { type: "string" },
	"simplifier-model": { type: "string" },
	"simplifier-effort": { type: "string" },
	"implementer-model": { type: "string" },
	"implementer-effort": { type: "string" },
	rounds: { type: "string" },
	finish: { type: "string" },
	cwd: { type: "string" },
	port: { type: "string" },
	resume: { type: "string", short: "r" },
	all: { type: "boolean" },
	yolo: { type: "boolean" },
	open: { type: "boolean" },
	check: { type: "boolean" },
	version: { type: "boolean", short: "v" },
	help: { type: "boolean", short: "h" },
} as const;

export interface CliConfig {
	help: boolean;
	version: boolean;
	builder: { spec: string; effort?: Effort };
	simplifier: { spec: string; effort?: Effort };
	rounds: number;
	finish: Finish;
	/** The builder's implementer subagents (Claude builders only). */
	implementer: ImplementerSettings;
	port: number;
	/** --port was given: don't fall back to a free port. */
	portExplicit: boolean;
	/** `ouroboros rc` / `remote-control`: also serve the page to the tailnet through `tailscale serve`. */
	remote: boolean;
	/** `ouroboros update`: update from the terminal instead of starting the app (`check`: only look, don't install). */
	update?: { check: boolean };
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
	/** Absolute paths of the folders a resumed workspace had sessions in (empty otherwise). */
	folders: string[];
	/** Settings given by a flag: these win over a workspace's saved preferences. */
	flags: Partial<Record<"builder" | "simplifier" | "rounds" | "finish" | "implementerModel" | "implementerEffort", boolean>>;
}

/** The implementer settings a session starts with: each field from `saved` (a resumed session's or its folder's),
 *  unless its flag was given, else the launch's `cfg`. */
export function implementerFrom(saved: ImplementerSettings | undefined, cfg: ImplementerSettings, flags: CliConfig["flags"] = {}): ImplementerSettings {
	return {
		model: (!flags.implementerModel && saved?.model) || cfg.model,
		effort: (!flags.implementerEffort && saved?.effort) || cfg.effort,
	};
}

/** `ouroboros resume <id>` (resume it), or `ouroboros resume [--all]` (pick from the list); `rest` is the other
 *  arguments, with the command, id and --all removed. */
export type ResumeCommand = { kind: "id"; id: string; rest: string[] } | { kind: "pick"; all: boolean; cwd?: string; rest: string[] };

/**
 * The `ouroboros resume` command in `argv`. Undefined unless `resume` is the first positional (`ouroboros -- resume …`
 * is a task), when the arguments don't parse, or with --help/--version: parseCli reports or answers those.
 */
export function resumeCommand(argv: string[]): ResumeCommand | undefined {
	let args;
	try {
		args = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: OPTIONS });
	} catch {
		return undefined;
	}
	const { tokens, values: v } = args;
	const first = tokens.find((t) => t.kind === "positional" || t.kind === "option-terminator");
	if (first?.kind !== "positional" || first.value !== "resume" || v.help || v.version) return undefined;
	if (v.resume !== undefined) throw new CliError("--resume cannot be combined with `ouroboros resume`");
	if (v.check) throw new CliError("--check is only valid with `ouroboros update`");
	const ids = tokens.filter((t) => t.kind === "positional" && t !== first);
	if (ids.length > 1) throw new CliError("resume takes at most one session id");
	const all = tokens.filter((t) => t.kind === "option" && t.name === "all");
	const drop = new Set([first.index, ...ids.map((t) => t.index), ...all.map((t) => t.index)]);
	const rest = argv.filter((_, i) => !drop.has(i));
	const id = ids[0]?.kind === "positional" ? ids[0].value : undefined;
	if (id !== undefined) {
		if (all.length) throw new CliError("--all only applies to `ouroboros resume` without an id");
		return { kind: "id", id, rest };
	}
	return { kind: "pick", all: all.length > 0, ...(v.cwd !== undefined && { cwd: v.cwd }), rest };
}

/** Flags given explicitly override the resumed session's settings. */
export function parseCli(argv: string[], loadSaved: (id: string) => SavedSession, loadWorkspace: (id: string) => SavedWorkspace | undefined = () => undefined): CliConfig {
	let args;
	try {
		args = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: OPTIONS });
	} catch (e) {
		throw new CliError(`${(e as Error).message}\n\n${HELP}`);
	}
	const { values: v } = args;
	// The command is the first positional, unless `--` came before it (`ouroboros -- rc …` is a task starting with rc).
	const first = args.tokens.find((t) => t.kind === "positional" || t.kind === "option-terminator");
	const remote = first?.kind === "positional" && (first.value === "rc" || first.value === "remote-control");
	const update = first?.kind === "positional" && first.value === "update";
	const positionals = remote || update ? args.positionals.slice(1) : args.positionals;
	const base = { builder: { spec: "" }, simplifier: { spec: "" }, rounds: 0, finish: DEFAULTS.finish, implementer: DEFAULTS.implementer, port: 0, portExplicit: false, remote: false, cwd: "", sessionCwd: "", yolo: false, open: false, task: "", loopEnabled: true, resumeMore: [], warnings: [], folders: [], flags: {} };
	if (v.help) return { ...base, help: true, version: false };
	if (v.version) return { ...base, help: false, version: true };
	if (update) {
		if (positionals.length) throw new CliError(`update takes no task; to start a task that begins with "update", run: ouroboros -- update ${positionals.join(" ")}`);
		const other = Object.keys(v).find((k) => k !== "check");
		if (other) throw new CliError(`--${other} is not valid with \`ouroboros update\``);
		return { ...base, help: false, version: false, update: { check: !!v.check } };
	}
	if (v.check) throw new CliError("--check is only valid with `ouroboros update`");
	if (v.all) throw new CliError("--all is only valid with `ouroboros resume`");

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

	const rounds = Number(v.rounds ?? saved?.rounds ?? DEFAULTS.rounds);
	if (!isValidRounds(rounds)) throw new CliError("--rounds must be a whole number from 0 to 20");
	const finish = (v.finish ?? saved?.finish ?? DEFAULTS.finish) as Finish;
	if (!FINISHES.includes(finish)) throw new CliError(`--finish must be one of ${FINISHES.join(", ")}`);
	const implementerModel = (v["implementer-model"] ?? saved?.implementer?.model ?? DEFAULTS.implementer.model).replace(/^claude:/i, "").toLowerCase();
	if (!isValidImplementerModel(implementerModel)) throw new CliError("--implementer-model must be sonnet, opus, haiku, fable, inherit or a Claude model id");
	const implementerEffort = (v["implementer-effort"] ?? saved?.implementer?.effort ?? DEFAULTS.implementer.effort) as Effort;
	if (!EFFORTS.includes(implementerEffort)) throw new CliError(`--implementer-effort must be one of ${EFFORTS.join(", ")}`);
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
		rounds,
		finish,
		implementer: { model: implementerModel, effort: implementerEffort },
		port,
		portExplicit: v.port !== undefined,
		remote,
		cwd,
		sessionCwd,
		yolo: !!v.yolo,
		open: !!v.open,
		task: positionals.join(" ").trim(),
		loopEnabled: saved?.loopEnabled !== false,
		resume: saved,
		workspace: workspace?.id,
		server: address,
		resumeMore,
		warnings,
		folders: workspace?.folders ?? [],
		flags: {
			builder: v["builder-model"] !== undefined || v["builder-effort"] !== undefined,
			simplifier: v["simplifier-model"] !== undefined || v["simplifier-effort"] !== undefined,
			rounds: v.rounds !== undefined,
			finish: v.finish !== undefined,
			implementerModel: v["implementer-model"] !== undefined,
			implementerEffort: v["implementer-effort"] !== undefined,
		},
	};
}

/**
 * The arguments a self-update relaunches ouroboros with. A launch that has started sessions (`workspaceId`, the
 * id its workspace file is saved under) resumes that workspace, which carries every session's settings. Otherwise
 * nothing is saved, so the new process gets the settings the launch was given as flags, but never its task (it
 * may already have run) or --open (the page is open already).
 */
export function relaunchArgs(cfg: CliConfig, workspaceId: string | undefined, remote: boolean): string[] {
	if (workspaceId) return [...(remote ? ["rc"] : []), "--resume", workspaceId];
	const { flags } = cfg;
	const args = [...(remote ? ["rc"] : []), "--cwd", cfg.cwd];
	if (flags.builder) args.push("--builder-model", cfg.builder.spec, ...(cfg.builder.effort ? ["--builder-effort", cfg.builder.effort] : []));
	if (flags.simplifier) args.push("--simplifier-model", cfg.simplifier.spec, ...(cfg.simplifier.effort ? ["--simplifier-effort", cfg.simplifier.effort] : []));
	if (flags.rounds) args.push("--rounds", String(cfg.rounds));
	if (flags.finish) args.push("--finish", cfg.finish);
	if (flags.implementerModel) args.push("--implementer-model", cfg.implementer.model);
	if (flags.implementerEffort) args.push("--implementer-effort", cfg.implementer.effort);
	if (cfg.yolo) args.push("--yolo");
	return args;
}

/** The argv that relaunches ouroboros with `args`: the compiled executable itself, or for a source checkout
 *  (`script` set, e.g. Bun.main) bun running that script. */
export const relaunchCommand = (execPath: string, script: string | undefined, args: string[]): string[] => [execPath, ...(script ? [script] : []), ...args];
