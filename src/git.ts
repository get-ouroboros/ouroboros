// Commit the loop's changes when its working directory is a git repository.

/** "builder: <first line of the task>", truncated to about 72 characters. */
export function commitMessage(task: string | undefined): string {
	const line = task?.trim().split("\n")[0]?.trim() || "simplify";
	const msg = `builder: ${line}`;
	return cap72(msg);
}

const cap72 = (s: string) => (s.length > 72 ? `${s.slice(0, 71)}…` : s);

/** Clean an agent-written commit message: drop code fences, wrapping quotes and blank edges; cap the summary at 72 chars. */
export function cleanMessage(text: string | undefined): string | undefined {
	let t = (text ?? "").trim();
	const fence = t.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
	if (fence) t = fence[1]!.trim();
	for (const q of ['"', "'", "`"]) {
		if (t.length > 1 && t.startsWith(q) && t.endsWith(q)) t = t.slice(1, -1).trim();
	}
	if (!t) return undefined;
	const [first, ...rest] = t.split("\n");
	const summary = cap72(first!.trim());
	const body = rest.join("\n").trim();
	return body ? `${summary}\n\n${body}` : summary;
}

async function git(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
	const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { code, out: (out + err).trim() };
}

/**
 * Stage and commit everything. Never throws: returns a line describing what happened, or undefined if cwd isn't a git repo.
 * write asks the implementer for the message (only once there is something to commit); if it fails or returns nothing,
 * the task-based commitMessage is used.
 */
export async function commitAll(cwd: string, task: string | undefined, write?: () => Promise<string | undefined>): Promise<string | undefined> {
	const inRepo = await git(cwd, ["rev-parse", "--is-inside-work-tree"]).then((r) => r.out === "true", () => false);
	if (!inRepo) return undefined;
	try {
		const add = await git(cwd, ["add", "-A"]);
		if (add.code !== 0) return `git add failed: ${add.out}`;
		if ((await git(cwd, ["diff", "--cached", "--quiet"])).code === 0) return "No changes to commit.";
		const written = write ? cleanMessage(await write().catch(() => undefined)) : undefined;
		const message = written ?? commitMessage(task);
		const c = await git(cwd, ["commit", "-m", message]);
		return c.code === 0 ? `Committed: ${message.split("\n")[0]}` : `git commit failed: ${c.out}`;
	} catch (e) {
		return `git commit failed: ${e instanceof Error ? e.message : String(e)}`;
	}
}
