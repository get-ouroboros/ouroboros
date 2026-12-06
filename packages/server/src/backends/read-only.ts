// Which shell commands a read-only agent (the simplifier, a side chat) may run, for every backend: read-only git and gh
// commands, ls, find and rg. isReadOnlyCommand checks a command; readOnlyCommandPolicy describes the rules to the agent.

import { resolveWorkspace } from "../workspace.ts";

// A command is split into words the way the shell would, and each word is checked as the program will see it. Outside
// single quotes only plain characters may appear: no shell operators, so nothing can be piped or redirected or run,
// and no double quotes, backslashes or braces, whose expansion is harder to follow. Single quotes are taken literally,
// so `--out''put=f` is checked as `--output=f`, and may hold anything but a newline, `git grep 'a && b;'` included.
// Outside them, &&, || and ; chain commands; a lone & or | is refused, so `&&&` and `|||` are too. Words are split
// on spaces and tabs only: a newline ends a command, like ;, so it is refused anywhere.
const WORD_PART = /'([^'\n\r]*)'|(&&|\|\||;)|([^\s;&|<>`$()'"\\{}]+)|([ \t]+)|([\s\S])/g;
const GLOB = /[*?[]/;

interface Word {
	/** The word as the program receives it, quotes removed. */
	text: string;
	/** An unquoted glob or ~ appears in it: the shell may replace the word with other words. */
	expands: boolean;
	/** An unquoted glob may expand it into a flag: the text before the glob is empty or starts with -. A file named
	 *  `-delete` turns `find . *` into `find . -delete`. */
	flagGlob: boolean;
}

/** The chained commands of a command line, each as its words, or undefined if the line holds anything but plain
 *  characters, single-quoted strings and the chaining operators, or a command is empty (`a &&`, `a ;; b`). */
function commands(line: string): Word[][] | undefined {
	let cmd: Word[] = [];
	const out = [cmd];
	let w: Word | undefined;
	for (const [, quoted, chain, bare, space] of line.matchAll(WORD_PART)) {
		if (chain !== undefined) {
			if (!cmd.length) return undefined;
			out.push((cmd = []));
		}
		if (chain !== undefined || space !== undefined) {
			w = undefined;
			continue;
		}
		if (quoted === undefined && bare === undefined) return undefined;
		if (!w) cmd.push((w = { text: "", expands: false, flagGlob: false }));
		if (bare !== undefined) {
			const glob = bare.search(GLOB);
			if (glob >= 0) {
				const before = w.text + bare.slice(0, glob);
				w.flagGlob ||= before === "" || before.startsWith("-");
			}
			w.expands ||= glob >= 0 || bare.includes("~");
		}
		w.text += quoted ?? bare;
	}
	return cmd.length ? out : undefined;
}

// Git subcommands that only read. One `-C <dir>` may come first, to reach a repository below the working directory;
// the directory must resolve inside it (see gitDirAllowed) and may not hold an unquoted ~ or glob, which the shell
// would expand after the check.
const GIT_READ = ["diff", "log", "show", "status", "blame", "grep", "ls-files", "rev-parse", "merge-base", "shortlog"];
// Long flags that make an otherwise read-only git subcommand write a file or run an external program. Subcommands
// built on parse-options (grep, blame, ...) take any unambiguous prefix of a long flag, e.g. `--open=x` for
// `--open-files-in-pager=x`, so a prefix is unsafe too; `--text` is a flag of its own, not short for `--textconv`.
const GIT_UNSAFE_LONG = ["output", "ext-diff", "textconv", "open-files-in-pager"];

/** True for a git argument that writes a file or runs a program; `sub` is the subcommand. */
function gitFlagUnsafe(arg: string, sub: string): boolean {
	if (arg.startsWith("--")) {
		const name = arg.slice(2).split("=")[0] ?? "";
		return name !== "" && name !== "text" && GIT_UNSAFE_LONG.some((u) => u.startsWith(name));
	}
	// `git grep -O<pager>` (also bundled, e.g. `-lO`) opens the matching files in a program. For diff and log, -O
	// only names a file to read the path order from.
	return sub === "grep" && /^-[^-]*O/.test(arg);
}

function isReadOnlyGit(w: Word[], cwd: string): boolean {
	let i = 1;
	let dir: string | undefined;
	if (w[i]?.text === "-C") {
		const d = w[i + 1];
		if (!d || d.expands) return false;
		dir = d.text;
		i += 2;
	}
	if (w[i]?.text === "--no-pager") i++;
	const sub = w[i]?.text ?? "";
	if (!GIT_READ.includes(sub) || w.slice(i + 1).some((a) => gitFlagUnsafe(a.text, sub))) return false;
	return dir === undefined || gitDirAllowed(cwd, dir);
}

// GitHub CLI commands that only read, so a reviewer can see the PR or review a task links to. `gh api` sends a GET
// unless given a method or fields, so its flags are allowlisted rather than denylisted (short flags can be bundled,
// e.g. `-if x` is `-i -f x`).
export const GH_READ = ["pr view", "pr diff", "pr checks", "pr list", "issue view", "issue list", "run view", "run list", "api"];
const GH_API_FLAG = /^(?:-[iqH]|--(?:include|paginate|slurp|silent|verbose)|--(?:jq|cache|hostname|header)(?:=.*)?)$/;

function isReadOnlyGh(args: string[]): boolean {
	const flags = args.filter((a) => a.startsWith("-"));
	if (args[1] === "api") return flags.every((f) => GH_API_FLAG.test(f));
	if (!GH_READ.includes(`${args[1]} ${args[2]}`)) return false;
	// --web (or -w, alone or bundled like -cw) opens a browser; nothing else these subcommands accept writes anything.
	return !flags.some((f) => /^(?:-[^-]*w|--web)/.test(f));
}

// `ls` and `find`, to see what a directory holds. Like Read, neither is confined to the working directory: only git
// (whose repository config can run programs) is. No ls flag writes a file or runs a program, so a glob that expands
// into flags is harmless there. These find primaries do (GNU and BSD find); find takes no abbreviations.
const FIND_UNSAFE = ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"];

// ripgrep, to search file contents. It takes no abbreviations, but --pre and --hostname-bin run a given program, and
// -z/--search-zip (also bundled, e.g. `-iz`) runs decompressors found on the PATH. No flag writes a file.
const RG_UNSAFE = /^(?:--(?:pre|hostname-bin|search-zip)(?:=|$)|-[^-]*z)/;

/**
 * True for a Bash command a read-only agent may run: read-only git subcommands, e.g. `git diff HEAD~1 -- src` or
 * `git grep -n 'foo bar'`, read-only GitHub CLI commands, e.g. `gh api repos/o/r/pulls/1/reviews/2`, `ls`, e.g.
 * `ls -la src`, `find` without the primaries that run programs or write files, e.g. `find src -name '*.ts'`, and
 * `rg` without the flags that run programs, e.g. `rg -n 'foo;' -g '*.ts'`, alone or chained with `&&`, `||` or `;`,
 * e.g. `git status --short && git diff`. Every command in the chain must pass on its own.
 */
export function isReadOnlyCommand(command: string, cwd: string): boolean {
	return commands(command)?.every((w) => isReadOnlyOne(w, cwd)) ?? false;
}

function isReadOnlyOne(w: Word[], cwd: string): boolean {
	const args = w.map((a) => a.text);
	if (args[0] === "ls") return true;
	if (w.some((a) => a.flagGlob)) return false;
	if (args[0] === "find") return !args.some((a) => FIND_UNSAFE.includes(a));
	if (args[0] === "rg") return !args.some((a) => RG_UNSAFE.test(a));
	if (args[0] === "git") return isReadOnlyGit(w, cwd);
	return args[0] === "gh" && isReadOnlyGh(args);
}

/** The rules isReadOnlyCommand applies, worded for the agent, to follow "may run only". */
export function readOnlyCommandPolicy(cwd: string): string {
	return (
		`read-only git commands (git ${GIT_READ.join(", git ")}; without --output, --ext-diff, --textconv, or -O or ` +
		`--open-files-in-pager for grep; \`git -C <dir>\` only for a directory inside the working directory, ${cwd}), ` +
		`GitHub CLI commands (gh ${GH_READ.join(", gh ")}; \`gh api\` only as a GET, without -X, -f, -F or --input), ` +
		`ls, find (without ${FIND_UNSAFE.join(", ")}) and rg (without --pre, --hostname-bin or -z/--search-zip), ` +
		"optionally chained with &&, || or ;, without pipes, redirects, double quotes, backslashes or braces. Put " +
		"patterns in single quotes, e.g. `find . -name '*.ts'`, `rg -g '*.ts' 'a|b'` or `git diff -- '*.ts'`: an " +
		"unquoted glob may not start a word or follow a leading -"
	);
}

/**
 * True when `git -C dir` stays inside `cwd`, symlinks followed. A session at the root may so reach every directory
 * opened under it; a session opened in a subdirectory only its own tree. A repository's config can run programs
 * (core.fsmonitor, diff.external, core.pager), so -C must not reach repositories elsewhere on the machine.
 */
function gitDirAllowed(cwd: string, dir: string): boolean {
	// resolveWorkspace collapses ".." before following symlinks, git after: `out/..` with `out` a symlink escapes.
	if (dir.split("/").includes("..")) return false;
	try {
		resolveWorkspace(cwd, dir);
		return true;
	} catch {
		return false;
	}
}
