// GitHub pull requests a session's agents create: detected from `gh pr create` calls, read with `gh pr view`.

import type { AgentEvent, PullRequestReview, PullRequestState, PullRequestStatus, SessionPullRequest } from "@get-ouroboros/ouroboros-protocol/types";

/** `gh pr create` as a command word (after the start, `&&`, `||`, `;`, `|`, `(`, `{` or a newline, optionally behind
 *  VAR=value assignments), tolerating gh's global --repo/-R flag before `pr`. */
const PR_CREATE = /(?:^|[\n;&|({]|\b(?:then|do|else)\b)\s*(?:[A-Za-z_]\w*=\S*\s+)*gh\s+(?:(?:-R|--repo)(?:\s+|=)\S+\s+)*pr\s+create\b/;

/** The shell command in a tool call's input: Claude's Bash `command`; ACP backends may name it `cmd` or `CommandLine`. */
function shellCommand(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const o = input as Record<string, unknown>;
	for (const key of ["command", "cmd", "CommandLine"]) {
		const v = o[key];
		if (typeof v === "string") return v;
		if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
	}
	return undefined;
}

/** Whether the shell command runs `gh pr create`. */
function isPrCreate(command: string): boolean {
	return PR_CREATE.test(command);
}

/** The pull requests named in `gh pr create`'s output (its URL on success, or the existing PR's URL when gh refuses
 *  because the branch has one), in order, each once; URLs are normalised without a trailing slash, query or fragment. */
function parsePullRequests(output: string | undefined): Pick<SessionPullRequest, "url" | "number" | "repo">[] {
	const found = new Map<string, Pick<SessionPullRequest, "url" | "number" | "repo">>();
	for (const m of (output ?? "").matchAll(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?!\d)/g)) {
		const url = `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`;
		if (!found.has(url)) found.set(url, { url, number: Number(m[3]), repo: `${m[1]}/${m[2]}` });
	}
	return [...found.values()];
}

/** A saved pull request, or undefined when it is malformed (restoring drops those). */
function parseSavedPullRequest(raw: unknown): SessionPullRequest | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.url !== "string") return undefined;
	const [base] = parsePullRequests(r.url);
	if (!base || base.url !== r.url || r.number !== base.number || r.repo !== base.repo || typeof r.at !== "number") return undefined;
	const pr: SessionPullRequest = { ...base, at: r.at };
	if (r.state === "open" || r.state === "draft" || r.state === "merged" || r.state === "closed") {
		pr.state = r.state;
		if (typeof r.title === "string") pr.title = r.title;
		if (r.review === "approved" || r.review === "changes_requested" || r.review === "review_required") pr.review = r.review;
		if (typeof r.checkedAt === "number") pr.checkedAt = r.checkedAt;
	}
	return pr;
}

/** Whether the pull request can still change (open, draft or not read yet). */
const isWatched = (pr: SessionPullRequest) => pr.state === undefined || pr.state === "open" || pr.state === "draft";

/** The status fields `gh pr view --json title,state,isDraft,reviewDecision` printed, or undefined when it isn't that. */
export function parsePullRequestView(json: string): PullRequestStatus | undefined {
	let v: Record<string, unknown>;
	try {
		v = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (typeof v !== "object" || v === null) return undefined;
	const state: PullRequestState | undefined = v.state === "OPEN" ? (v.isDraft ? "draft" : "open") : v.state === "MERGED" ? "merged" : v.state === "CLOSED" ? "closed" : undefined;
	if (!state) return undefined;
	const decision = typeof v.reviewDecision === "string" ? v.reviewDecision.toLowerCase() : "";
	const review = decision === "approved" || decision === "changes_requested" || decision === "review_required" ? (decision as PullRequestReview) : undefined;
	return {
		state,
		...(review && { review }),
		...(typeof v.title === "string" && { title: v.title }),
	};
}

/** Reads a pull request's status with the gh CLI, run in `cwd`. Undefined when gh is missing, not signed in, or fails. */
async function readPullRequest(url: string, cwd: string): Promise<PullRequestStatus | undefined> {
	try {
		const proc = Bun.spawn(["gh", "pr", "view", url, "--json", "title,state,isDraft,reviewDecision"], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const timer = setTimeout(() => proc.kill(), 15_000);
		const out = await new Response(proc.stdout).text().finally(() => clearTimeout(timer));
		if ((await proc.exited) !== 0) return undefined;
		return parsePullRequestView(out);
	} catch {
		return undefined;
	}
}

/** How often the status of the open pull requests is read again. */
const REFRESH_MS = 2 * 60_000;

/** The pull requests a session's agents create: detects them in tool events, keeps their status current while they can
 *  still change, and calls onChange when the list or a status changed. */
export class PullRequestTracker {
	private prs: SessionPullRequest[] = [];
	/** Ids of running tool calls that run `gh pr create`. */
	private calls = new Set<string>();
	private timer?: ReturnType<typeof setInterval>;
	/** URLs whose status is being read. */
	private reading = new Set<string>();
	private closed = false;
	/** Bumped by clear(): a read started before it must not touch what came after. */
	private generation = 0;

	constructor(
		private cwd: string,
		private onChange: () => void,
		private read: (url: string, cwd: string) => Promise<PullRequestStatus | undefined> = readPullRequest,
	) {}

	/** The pull requests, oldest first (copies). */
	list(): SessionPullRequest[] {
		return this.prs.map((p) => ({ ...p }));
	}

	/** Loads saved entries (dropping malformed and repeated ones) and reads the status of those that can still change. */
	restore(raw: unknown) {
		if (!Array.isArray(raw)) return;
		for (const item of raw) {
			const pr = parseSavedPullRequest(item);
			if (pr && !this.prs.some((p) => p.url === pr.url)) this.prs.push(pr);
		}
		if (this.prs.length) void this.refresh();
	}

	/** Notes a `gh pr create` call (by its input, which a backend may report on either event) and, when it ends,
	 *  records the pull requests its output names: the new one, or the one gh says the branch already has. */
	onTool(event: Extract<AgentEvent, { type: "tool" }>) {
		const command = shellCommand(event.input);
		if (command !== undefined && isPrCreate(command)) this.calls.add(event.id);
		if (event.status === "started" || !this.calls.delete(event.id)) return;
		const added: string[] = [];
		for (const found of parsePullRequests(event.output)) {
			if (this.prs.some((p) => p.url === found.url)) continue;
			this.prs.push({ ...found, at: Date.now() });
			added.push(found.url);
		}
		if (!added.length) return;
		this.onChange();
		void this.refresh(added);
	}

	/** Forgets every pull request (a cleared conversation starts with none) and stops the refresh timer; calls still
	 *  running and reads in flight are dropped. */
	clear() {
		this.generation++;
		this.prs = [];
		this.calls.clear();
		this.reading.clear();
		this.watch();
	}

	/** Stops the refresh timer; later reads are dropped. */
	close() {
		this.closed = true;
		this.watch();
	}

	/** Reads the status of the given pull requests (default: those still open or unread) and calls onChange when
	 *  something changed; a failed read leaves the fields as they were. Keeps the timer running while any is watched.
	 *  Always reports after a read has finished, so never synchronously. */
	private async refresh(urls = this.prs.filter(isWatched).map((p) => p.url)) {
		const gen = this.generation;
		const stale = () => this.closed || this.generation !== gen;
		let changed = false;
		await Promise.all(
			urls.map(async (url) => {
				if (this.reading.has(url)) return;
				this.reading.add(url);
				try {
					const status = await this.read(url, this.cwd).catch(() => undefined);
					const pr = this.prs.find((p) => p.url === url);
					if (!status || !pr || stale()) return;
					if (pr.title !== (status.title ?? pr.title) || pr.state !== status.state || pr.review !== status.review) changed = true;
					pr.title = status.title ?? pr.title;
					pr.state = status.state;
					pr.review = status.review;
					pr.checkedAt = Date.now();
				} finally {
					if (this.generation === gen) this.reading.delete(url);
				}
			}),
		);
		if (stale()) return;
		if (changed) this.onChange();
		this.watch();
	}

	/** Starts the periodic status refresh while a pull request is open or unread, and stops it when none is. */
	private watch() {
		if (this.closed || !this.prs.some(isWatched)) {
			clearInterval(this.timer);
			this.timer = undefined;
		} else if (!this.timer) {
			this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
			(this.timer as { unref?: () => void }).unref?.();
		}
	}
}
