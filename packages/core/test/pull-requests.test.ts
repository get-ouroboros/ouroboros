import { describe, expect, test } from "bun:test";
import type { AgentEvent, BackendKind, PullRequestStatus, SessionPullRequest } from "@get-ouroboros/ouroboros-protocol/types";
import { parsePullRequestView, PullRequestTracker } from "../src/pull-requests.ts";
import { Session, type SessionOptions } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";

const URL1 = "https://github.com/acme/widgets/pull/12";
const URL2 = "https://github.com/acme/widgets/pull/13";

const view = (o: object) => parsePullRequestView(JSON.stringify(o));

type ToolEvent = Extract<AgentEvent, { type: "tool" }>;

/** Feeds the tracker a gh call: started with its input, then ended with the output. */
function call(t: PullRequestTracker, command: string, output: string, o: { id?: string; status?: "completed" | "failed"; input?: unknown } = {}) {
	const id = o.id ?? "t";
	const base = { type: "tool", id, name: "Bash", summary: command } as const;
	t.onTool({ ...base, status: "started", input: o.input ?? { command } } satisfies ToolEvent);
	t.onTool({ ...base, status: o.status ?? "completed", output } satisfies ToolEvent);
}

const tracker = (read?: (url: string, cwd: string) => Promise<PullRequestStatus | undefined>, onChange = () => {}) => new PullRequestTracker("/tmp/x", onChange, read ?? (async () => undefined));

describe("PullRequestTracker detection", () => {
	test("finds the URL gh prints, and the one it names when the PR already exists", () => {
		const t = tracker();
		call(t, "gh pr create", `Creating pull request for x into main in acme/widgets\n\n${URL1}\n`);
		expect(t.list()).toMatchObject([{ url: URL1, number: 12, repo: "acme/widgets" }]);
		const u = tracker();
		call(u, "gh pr create", `a pull request for branch "x" into branch "main" already exists:\n${URL1}/\n`);
		expect(u.list()[0]?.url).toBe(URL1);
		const v = tracker();
		call(v, "gh pr create", `${URL1}#issuecomment-1 and ${URL1} and ${URL2}`);
		expect(v.list().map((p) => p.number)).toEqual([12, 13]);
		t.close();
		u.close();
		v.close();
	});

	test("finds nothing without a URL", () => {
		const t = tracker();
		call(t, "gh pr create", "error: no commits between main and x");
		call(t, "gh pr create", "https://github.com/acme/widgets/issues/3", { id: "b" });
		call(t, "gh pr create", "", { id: "c" });
		expect(t.list()).toEqual([]);
	});

	test("recognises gh pr create as a command word only", () => {
		for (const c of ["gh pr create --title x", "git push && gh pr create", "cd x; gh pr create -f", "echo | gh pr create", "GH_TOKEN=abc gh pr create", "gh -R acme/widgets pr create", "gh --repo acme/widgets pr create", "a\ngh pr create"]) {
			const t = tracker();
			call(t, c, URL1);
			expect(t.list().length).toBe(1);
			t.close();
		}
		for (const c of ["gh pr view 12", "gh pr list", "echo gh pr create", "ghx pr create", "gh issue create"]) {
			const t = tracker();
			call(t, c, URL1);
			expect(t.list().length).toBe(0);
		}
	});

	test("reads the command from the input a backend reports", () => {
		for (const input of [{ command: "gh pr create" }, { cmd: "gh pr create" }, { CommandLine: "gh pr create" }, { command: ["gh", "pr", "create"] }]) {
			const t = tracker();
			call(t, "x", URL1, { input });
			expect(t.list().length).toBe(1);
			t.close();
		}
		const t = tracker();
		call(t, "x", URL1, { input: { file_path: "x" } });
		call(t, "x", URL1, { id: "b", input: "gh pr create" });
		expect(t.list().length).toBe(0);
	});
});

describe("PullRequestTracker restore", () => {
	test("drops malformed saved entries, and status fields without a valid state", () => {
		const ok = { url: URL1, number: 12, repo: "acme/widgets", at: 5, state: "open", title: "T", review: "approved", checkedAt: 7, bogus: 1 };
		const load = (...raw: unknown[]) => {
			const t = tracker();
			t.restore(raw);
			t.close();
			return t.list();
		};
		expect(load(ok)).toEqual([{ url: URL1, number: 12, repo: "acme/widgets", at: 5, state: "open", title: "T", review: "approved", checkedAt: 7 }]);
		expect(load({ ...ok, state: "bogus" })).toEqual([{ url: URL1, number: 12, repo: "acme/widgets", at: 5 }]);
		expect(load({ ...ok, number: 13 })).toEqual([]);
		expect(load({ ...ok, url: "https://example.com/x" })).toEqual([]);
		expect(load({ ...ok, at: "x" })).toEqual([]);
		expect(load(null, ok, ok).length).toBe(1);
		const t = tracker();
		t.restore("nope");
		expect(t.list()).toEqual([]);
	});
});

describe("PullRequestTracker refresh", () => {
	const saved: SessionPullRequest = { url: URL1, number: 12, repo: "acme/widgets", at: 5, state: "open", title: "T", review: "review_required" };

	test("calls onChange only when title, state or review changed, never synchronously from restore, and keeps fields on a failed read", async () => {
		let status: PullRequestStatus | undefined = { title: "T", state: "open", review: "review_required" };
		let changes = 0;
		const t = tracker(async () => status, () => changes++);
		t.restore([saved]);
		expect(changes).toBe(0);
		await Bun.sleep(5);
		expect(changes).toBe(0);
		expect(t.list()[0]?.checkedAt).toBeNumber();
		status = { title: "T", state: "merged" };
		t.restore([{ ...saved, url: URL2, number: 13 }]);
		await Bun.sleep(5);
		expect(changes).toBe(1);
		expect(t.list().map((p) => [p.state, p.review])).toEqual([["merged", undefined], ["merged", undefined]]);
		t.close();
	});

	test("a failed or throwing read changes nothing, and a merged PR is not read", async () => {
		let reads = 0;
		let changes = 0;
		const t = tracker(async () => {
			reads++;
			throw new Error("gh missing");
		}, () => changes++);
		t.restore([saved, { ...saved, url: URL2, number: 13, state: "merged" }]);
		await Bun.sleep(5);
		expect(reads).toBe(1);
		expect(changes).toBe(0);
		expect(t.list()[0]).toEqual(saved);
		t.close();
	});

	test("reads a PR once at a time", async () => {
		let reads = 0;
		const t = tracker(async () => {
			reads++;
			await Bun.sleep(10);
			return { state: "open" };
		});
		t.restore([saved]);
		t.restore([saved]);
		await Bun.sleep(30);
		expect(reads).toBe(1);
		t.close();
	});
});

describe("PullRequestTracker clear", () => {
	test("drops the PRs, and a read in flight neither reports nor lands on a PR detected again after it", async () => {
		const pending: ((s: PullRequestStatus | undefined) => void)[] = [];
		let changes = 0;
		const t = tracker(
			() => new Promise((resolve) => pending.push(resolve)),
			() => changes++,
		);
		call(t, "gh pr create", `${URL1} ${URL2}`);
		expect(changes).toBe(1);
		// URL1's read settles with a change while URL2's is still pending; then the conversation is cleared.
		pending[0]!({ state: "open", title: "Old" });
		await Bun.sleep(1);
		t.clear();
		expect(t.list()).toEqual([]);
		// The fresh conversation finds URL2, still being read from before the clear: it is read anew, not skipped.
		call(t, "gh pr create", URL2, { id: "b" });
		expect(pending.length).toBe(3);
		expect(changes).toBe(2);
		pending[1]!({ state: "merged", title: "Stale" });
		await Bun.sleep(1);
		expect(changes).toBe(2);
		expect(t.list()[0]?.state).toBeUndefined();
		pending[2]!({ state: "draft", title: "New" });
		await Bun.sleep(1);
		expect(t.list()).toMatchObject([{ url: URL2, state: "draft", title: "New" }]);
		expect(changes).toBe(3);
		t.close();
	});
});

describe("parsePullRequestView", () => {
	test("maps gh pr view's JSON", () => {
		expect(view({ title: "T", state: "OPEN", isDraft: true, reviewDecision: "" })).toEqual({ title: "T", state: "draft" });
		expect(view({ title: "T", state: "OPEN", isDraft: false, reviewDecision: "CHANGES_REQUESTED" })?.review).toBe("changes_requested");
		expect(view({ state: "MERGED", reviewDecision: "APPROVED" })).toMatchObject({ state: "merged", review: "approved" });
		expect(view({ state: "CLOSED", reviewDecision: "REVIEW_REQUIRED" })).toMatchObject({ state: "closed", review: "review_required" });
		expect(view({ state: "WEIRD" })).toBeUndefined();
		expect(parsePullRequestView("nope")).toBeUndefined();
	});
});

function setup(extra?: Partial<SessionOptions>) {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		readPullRequest: async () => undefined,
		...extra,
	});
	return { session, builder: created[0]! };
}

const bash = (id: string, command: string, output: string, status: "completed" | "failed" = "completed", parentId?: string): ((e: (a: AgentEvent) => void) => void) => (emit) => {
	emit({ type: "tool", id, name: "Bash", summary: command, status: "started", input: { command }, ...(parentId && { parentId }) });
	emit({ type: "tool", id, name: "Bash", summary: command, status, output, ...(parentId && { parentId }) });
};

async function run(builder: FakeBackend, session: Session, ...calls: ReturnType<typeof bash>[]) {
	builder.replies.push(async (_p, onEvent) => {
		for (const c of calls) c(onEvent);
		return { stopReason: "end_turn" } as never;
	});
	await session.chat("builder", "go");
}

describe("Session", () => {
	test("detects a PR from a started and completed gh pr create call", async () => {
		const { session, builder } = setup();
		await run(builder, session, bash("t1", "gh pr view 1", URL2), bash("t2", "gh pr create -f", `${URL1}\n`));
		expect(session.snapshot().prs).toMatchObject([{ url: URL1, number: 12, repo: "acme/widgets" }]);
		expect(session.summary().prs?.[0]?.url).toBe(URL1);
		expect(session.transcript().prs?.[0]?.url).toBe(URL1);
		await session.close();
	});

	test("a failed call that names the existing PR counts, and a repeat is deduped", async () => {
		const { session, builder } = setup();
		await run(builder, session, bash("t1", "gh pr create", `a pull request for branch "x" already exists:\n${URL1}`, "failed"), bash("t2", "gh pr create", URL1), bash("t3", "gh pr create", "no URL here"));
		expect(session.snapshot().prs?.map((p) => p.url)).toEqual([URL1]);
		await session.close();
	});

	test("snapshots hold copies, and no PRs leaves the field out", async () => {
		const { session, builder } = setup();
		expect(session.snapshot().prs).toBeUndefined();
		expect(session.summary().prs).toBeUndefined();
		await run(builder, session, bash("t1", "gh pr create", URL1));
		session.snapshot().prs![0]!.title = "mutated";
		expect(session.snapshot().prs![0]!.title).toBeUndefined();
		await session.close();
	});

	test("a subagent's call counts", async () => {
		const { session, builder } = setup();
		await run(builder, session, bash("t1", "gh pr create", URL2, "completed", "agent1"));
		expect(session.snapshot().prs?.[0]?.number).toBe(13);
		await session.close();
	});

	test("emits state when a PR is detected", async () => {
		const { session, builder } = setup();
		const prs: number[] = [];
		session.subscribe((e) => e.type === "state" && prs.push(e.state.prs?.length ?? 0));
		await run(builder, session, bash("t1", "gh pr create", URL1));
		expect(prs).toContain(1);
		await session.close();
	});

	test("clearing the builder's conversation drops the PRs and stops reading them; clearing another pane keeps them", async () => {
		const { session, builder } = setup({ simplifier: { spec: "claude:opus" }, readPullRequest: async () => ({ state: "open" }) });
		await run(builder, session, bash("t1", "gh pr create", URL1));
		await Bun.sleep(5);
		await session.reset("simplifier");
		expect(session.snapshot().prs?.map((p) => p.url)).toEqual([URL1]);
		const states: (number | undefined)[] = [];
		session.subscribe((e) => e.type === "state" && states.push(e.state.prs?.length));
		await session.chat("builder", "/clear");
		expect(session.snapshot().prs).toBeUndefined();
		expect(session.summary().prs).toBeUndefined();
		expect(session.transcript().prs).toBeUndefined();
		expect(states.at(-1)).toBeUndefined();
		await run(builder, session, bash("t2", "gh pr create", URL2));
		expect(session.snapshot().prs?.map((p) => p.url)).toEqual([URL2]);
		await session.close();
	});

	test("restores PRs from a transcript, dropping malformed ones, and a fork does not copy them", async () => {
		const good: SessionPullRequest = { url: URL1, number: 12, repo: "acme/widgets", at: 5, state: "merged" };
		const { session } = setup({ restore: { events: [], prs: [good, { url: "x" } as never, good] } });
		expect(session.snapshot().prs).toEqual([good]);
		expect((await session.forkSource()).restore.prs).toBeUndefined();
		await session.close();
	});

	test("features.pullRequests off detects nothing, reads nothing and drops restored PRs", async () => {
		const reads: string[] = [];
		const good: SessionPullRequest = { url: URL1, number: 12, repo: "acme/widgets", at: 5 };
		const { session, builder } = setup({ features: { pullRequests: false }, restore: { events: [], prs: [good] }, readPullRequest: async (url) => (reads.push(url), undefined) });
		expect(session.snapshot().features.pullRequests).toBe(false);
		await run(builder, session, bash("t1", "gh pr create", URL2));
		await Bun.sleep(5);
		expect(session.snapshot().prs).toBeUndefined();
		expect(session.summary().prs).toBeUndefined();
		expect(session.transcript().prs).toBeUndefined();
		expect(reads).toEqual([]);
		await session.close();
	});

	test("reads the status with the injected reader, on detection and on restore, emitting only on change", async () => {
		const reads: string[] = [];
		let status: PullRequestStatus | undefined = { title: "Add widgets", state: "open", review: "review_required" };
		const readPullRequest = async (url: string, cwd: string) => {
			reads.push(`${url} ${cwd}`);
			return status;
		};
		const { session, builder } = setup({ readPullRequest });
		const states: SessionPullRequest[][] = [];
		session.subscribe((e) => e.type === "state" && e.state.prs && states.push(e.state.prs));
		await run(builder, session, bash("t1", "gh pr create", URL1));
		await Bun.sleep(5);
		expect(reads).toEqual([`${URL1} /tmp/x`]);
		expect(session.snapshot().prs?.[0]).toMatchObject({ title: "Add widgets", state: "open", review: "review_required" });
		expect(session.snapshot().prs?.[0]?.checkedAt).toBeNumber();
		const emitted = states.length;
		await session.close();

		// After restore: an open PR is read again, an unchanged result emits nothing, a merged PR is not read.
		const restored = session.snapshot().prs!;
		const second = setup({ restore: { events: [], prs: [restored[0]!, { ...restored[0]!, url: URL2, number: 13, state: "merged" }] }, readPullRequest });
		await Bun.sleep(5);
		expect(reads).toEqual([`${URL1} /tmp/x`, `${URL1} /tmp/x`]);
		expect(emitted).toBeGreaterThan(0);
		status = undefined;
		await second.session.close();
	});
});
