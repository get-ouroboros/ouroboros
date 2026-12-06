// Which shell commands a read-only agent (the simplifier, a side chat) may run, for every backend.

import { resolveWorkspace } from "../workspace.ts";

// Git subcommands that only read. Read-only agents may run them with no shell operators inside a command, so nothing
// can be piped or redirected, and no quotes, backslashes or braces, which the shell could use to hide a flag from
// GIT_UNSAFE_FLAG. Several commands may be chained with &&, || or ; (see isReadOnlyCommand). One `-C <dir>` may come
// first, to reach a repository below the working directory; the directory must resolve inside it (see gitDirAllowed).
// It may not hold ~ or glob characters, which the shell would expand after the check.
const SHELL_CHARS = `;&|<>\`$()'"\\\\{}`;
const SAFE_ARGS = `(?: [^${SHELL_CHARS}\\n]*)?$`;
export const GIT_READ = ["diff", "log", "show", "status", "blame", "ls-files", "rev-parse", "merge-base", "shortlog"];
const READ_ONLY_GIT = new RegExp(`^git(?: -C ([^\\s~*?\\[${SHELL_CHARS}]+))?(?: --no-pager)? (?:${GIT_READ.join("|")})${SAFE_ARGS}`);
// Flags that make an otherwise read-only git subcommand write a file or run an external program.
const GIT_UNSAFE_FLAG = /(?:^|\s)(?:--output(?:=|\s|$)|--ext-diff\b|--textconv\b)/;

// GitHub CLI commands that only read, so a reviewer can see the PR or review a task links to. Same character rules
// as git. `gh api` sends a GET unless given a method or fields, so its flags are allowlisted rather than denylisted
// (short flags can be bundled, e.g. `-if x` is `-i -f x`).
export const GH_READ = ["pr view", "pr diff", "pr checks", "pr list", "issue view", "issue list", "run view", "run list", "api"];
const READ_ONLY_GH = new RegExp(`^gh (?:${GH_READ.join("|")})${SAFE_ARGS}`);
const GH_API_FLAG = /^(?:-[iqH]|--(?:include|paginate|slurp|silent|verbose)|--(?:jq|cache|hostname|header)(?:=.*)?)$/;

function isReadOnlyGh(c: string): boolean {
	if (!READ_ONLY_GH.test(c)) return false;
	const flags = c.split(/\s+/).filter((a) => a.startsWith("-"));
	if (c.startsWith("gh api")) return flags.every((f) => GH_API_FLAG.test(f));
	// --web (or -w, alone or bundled like -cw) opens a browser; nothing else these subcommands accept writes anything.
	return !flags.some((f) => /^(?:-[^-]*w|--web)/.test(f));
}

/**
 * True for a Bash command a read-only agent may run: read-only git subcommands, e.g. `git diff HEAD~1 -- src`,
 * and read-only GitHub CLI commands, e.g. `gh api repos/o/r/pulls/1/reviews/2`, alone or chained with `&&`, `||`
 * or `;`, e.g. `git status --short && git diff`. Every command in the chain must pass on its own; with quotes
 * banned, an operator can't be hidden inside an argument.
 */
export function isReadOnlyCommand(command: string, cwd: string): boolean {
	return command.split(/&&|\|\||;/).every((part) => {
		const c = part.trim();
		const git = READ_ONLY_GIT.exec(c);
		if (git) return !GIT_UNSAFE_FLAG.test(c) && (git[1] === undefined || gitDirAllowed(cwd, git[1]));
		return isReadOnlyGh(c);
	});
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
