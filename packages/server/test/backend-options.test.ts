import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { FeedbackInput, FeedbackReport } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, isReadOnlyCommand, permissionRequest, reviewerOnly, SHELL_FENCE_NOTE, taskNoteFor, type ClaudeBackendOptions } from "../src/backends/claude.ts";
import { readOnlyCommandPolicy } from "../src/backends/read-only.ts";
import { FEEDBACK_LIST_NOTE, FEEDBACK_LIST_TOOL, FEEDBACK_NOTE, FEEDBACK_TOOL } from "../src/backends/feedback-tool.ts";
import { SUGGEST_NOTES, SUGGEST_SERVER, SUGGEST_TOOL } from "../src/backends/suggest-tool.ts";
import { CANCEL_QUESTION_TOOL, QUESTION_NOTE, QUESTION_SERVER } from "../src/backends/question-tool.ts";
import { WAIT_NOTE } from "../src/backends/wait-tool.ts";
import { DESIGN_CHECK } from "../src/review-criteria.ts";
import { createBackend } from "../src/backends/index.ts";
import { compileEntrySource } from "../src/compile-entry.ts";

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
	feedback(input: FeedbackInput): Promise<string> {
		return this.submitFeedback(input);
	}
}
const base: ClaudeBackendOptions = { role: "builder", cwd: import.meta.dir, model: "claude-opus-5-5", readOnly: false };

test("buildOptions is unchanged without configure", () => {
	const o = new Probe(base).options();
	expect(o.settingSources).toEqual(["user", "project", "local"]);
	expect(o.model).toBe("claude-opus-5-5");
});

const appendOf = (o: Options) => (o.systemPrompt as { append?: string }).append ?? "";

test("the builder plans, may ask questions, and delegates to Sonnet implementers at medium effort", () => {
	const o = new Probe({ ...base, askQuestion: async () => undefined }).options();
	// No restricted tool list: AskUserQuestion is available, and its hook asks the user.
	expect(o.tools).toBeUndefined();
	expect(o.hooks?.PreToolUse?.some((m) => m.matcher === "AskUserQuestion")).toBe(true);
	expect(o.permissionMode).toBe("auto");
	expect(appendOf(o)).toContain("AskUserQuestion");
	expect(appendOf(o)).toContain("Don't wait for approval");
	expect(o.agents?.implementer).toMatchObject({ model: "sonnet", effort: "medium" });
});

test("every role is told to label shell commands so the UI can run them", () => {
	for (const opts of [base, { ...base, readOnly: true }, { ...base, side: true }]) expect(appendOf(new Probe(opts).options())).toContain(SHELL_FENCE_NOTE);
});

test("the implementer subagent follows the options and setImplementer for the next query", () => {
	const probe = new Probe({ ...base, implementer: { model: "claude-sonnet-5-5", effort: "high" } });
	expect(probe.options().agents?.implementer).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
	probe.setImplementer?.({ model: "inherit", effort: "low" });
	expect(probe.options().agents?.implementer).toMatchObject({ model: "inherit", effort: "low" });
	expect(new Probe({ ...base, readOnly: true }).options().agents?.implementer).toBeUndefined();
});

test("onFeedback turns on the harness feedback server, pre-allows its tool and adds the note; a fresh server each query", () => {
	const probe = new Probe({ ...base, onFeedback: () => {} });
	const o = probe.options();
	expect(o.mcpServers?.harness).toBeDefined();
	expect(o.allowedTools).toBeUndefined();
	expect(o.hooks?.PreToolUse?.find((m) => m.matcher === FEEDBACK_TOOL)?.hooks).toHaveLength(2);
	expect(appendOf(o)).toContain(FEEDBACK_NOTE);
	expect(probe.options().mcpServers?.harness).not.toBe(o.mcpServers?.harness);

	const side = new Probe({ ...base, readOnly: true, side: true, onFeedback: () => {} }).options();
	expect(side.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
	expect(side.mcpServers?.harness).toBeDefined();
	expect(appendOf(side)).toContain(FEEDBACK_NOTE);
});

test("the read-only simplifier may spawn read-only reviewer subagents; a side chat may not", () => {
	const simplifier = new Probe({ ...base, role: "simplifier", readOnly: true }).options();
	expect(simplifier.tools).toEqual(["Read", "Grep", "Glob", "Bash", "Agent"]);
	expect(Object.keys(simplifier.agents ?? {})).toEqual(["reviewer"]);
	expect(simplifier.agents!.reviewer!.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
	expect(appendOf(simplifier)).toContain("`reviewer` subagents");
	expect(appendOf(simplifier)).toMatch(/always spawn at least one/);
	const reviewer = simplifier.agents!.reviewer!.prompt;
	expect(reviewer).toMatch(/correctness[\s\S]*simplifications/);
	expect(reviewer).toMatch(/Never edit files/);
	expect(reviewer).toContain(DESIGN_CHECK);
	expect(simplifier.hooks?.PreToolUse?.find((m) => m.matcher === "^(Agent|Task)$")?.hooks).toEqual([reviewerOnly]);
	const side = new Probe({ ...base, readOnly: true, side: true }).options();
	expect(side.tools).not.toContain("Agent");
	expect(side.agents).toBeUndefined();
	expect(side.hooks?.PreToolUse?.some((m) => m.matcher === "^(Agent|Task)$")).toBeFalsy();
	expect(appendOf(side)).not.toContain("`reviewer` subagents");
});

test("a side chat gets the side-question prompt and note, and may not delegate", () => {
	const side = new Probe({ ...base, readOnly: true, side: true }).options();
	expect(appendOf(side)).toContain("side question (/btw)");
	expect(appendOf(side)).toContain("don't delegate or spawn subagents");
	expect(appendOf(side)).not.toContain("You are a reviewer");
	expect(side.disallowedTools).toEqual(expect.arrayContaining(["Agent", "Task"]));
	expect(new Probe({ ...base, readOnly: true }).options().disallowedTools).toBeUndefined();
	// side implies read-only even if the factory left readOnly off
	const loose = new Probe({ ...base, readOnly: false, side: true }).options();
	expect(loose.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
	expect(loose.agents).toBeUndefined();
	expect(loose.disallowedTools).toEqual(["Agent", "Task"]);
	expect(loose.hooks?.PreToolUse?.some((m) => m.matcher === "Bash")).toBe(true);
	const note = taskNoteFor({ readOnly: true, side: true });
	expect(note).toContain("side question");
	expect(taskNoteFor({ readOnly: true, side: true, taskNote: "mine" })).toBe("mine");
	expect(taskNoteFor({ readOnly: true, side: true, taskNote: false })).toBe("");
	expect(taskNoteFor({ readOnly: true })).toBe("");
	expect(taskNoteFor({ readOnly: false })).toContain("is a task");
});

test("listFeedback adds list_feedback to the harness server, pre-allows it (read-only too) and extends the note", () => {
	type Tools = Record<string, { description?: string }>;
	const toolsOf = (o: Options) => (o.mcpServers!.harness as unknown as { instance: Record<string, Tools> }).instance["_registeredTools"]!;
	for (const opts of [base, { ...base, role: "simplifier" as const, readOnly: true }]) {
		const o = new Probe({ ...opts, onFeedback: () => {}, listFeedback: () => [] }).options();
		expect(Object.keys(toolsOf(o)).toSorted()).toEqual(["list_feedback", "submit_feedback"]);
		expect(toolsOf(o).submit_feedback!.description).toContain("list_feedback");
		expect(o.hooks?.PreToolUse?.find((m) => m.matcher === FEEDBACK_LIST_TOOL)?.hooks).toHaveLength(1);
		expect(appendOf(o)).toContain(`${FEEDBACK_NOTE} ${FEEDBACK_LIST_NOTE}`);
	}
	const plain = new Probe({ ...base, onFeedback: () => {} }).options();
	expect(Object.keys(toolsOf(plain))).toEqual(["submit_feedback"]);
	expect(toolsOf(plain).submit_feedback!.description).not.toContain("list_feedback");
	expect(appendOf(plain)).not.toContain(FEEDBACK_LIST_NOTE);
	expect(plain.hooks?.PreToolUse?.some((m) => m.matcher === FEEDBACK_LIST_TOOL)).toBeFalsy();
	// listFeedback alone, without onFeedback, turns nothing on.
	expect(new Probe({ ...base, listFeedback: () => [] }).options().mcpServers).toBeUndefined();
});

test("without onFeedback there is no feedback server, allowed tool or note", () => {
	for (const opts of [base, { ...base, role: "simplifier" as const, readOnly: true }]) {
		const o = new Probe(opts).options();
		expect(o.mcpServers).toBeUndefined();
		expect(o.hooks?.PreToolUse?.some((m) => m.matcher === FEEDBACK_TOOL)).toBeFalsy();
		expect(appendOf(o)).not.toContain(FEEDBACK_NOTE);
		expect(appendOf(o)).toBe(appendOf(new Probe({ ...opts, onFeedback: () => {} }).options()).split(`\n\n${FEEDBACK_NOTE}`)[0]!);
	}
});

test("submitFeedback reports role, kind and model, records a repeat once, and lets a failure through", async () => {
	const seen: FeedbackReport[] = [];
	const probe = new Probe({ ...base, onFeedback: (r) => void seen.push(r) });
	const input: FeedbackInput = { category: "friction", title: "Slow", details: "Grep took a minute." };
	expect(await probe.feedback(input)).toMatch(/recorded/);
	expect(await probe.feedback({ ...input })).toBe("Already recorded.");
	expect(seen).toEqual([{ ...input, role: "builder", kind: "claude", model: "claude-opus-5-5" }]);

	let fail = true;
	const flaky = new Probe({ ...base, onFeedback: () => {
		if (fail) throw new Error("disk full");
	} });
	await expect(flaky.feedback(input)).rejects.toThrow("disk full");
	fail = false;
	expect(await flaky.feedback(input)).toMatch(/recorded/); // a failed entry is not counted as recorded
});

const addRecon: ClaudeBackendOptions["configure"] = (o) => ({ ...o, agents: { ...o.agents, recon: { description: "", prompt: "", model: "haiku" } } });

test("a feedback call from a subagent is filed under it, with the model of its definition after configure", async () => {
	const seen: FeedbackReport[] = [];
	const o = new Probe({ ...base, onFeedback: (r) => void seen.push(r), askQuestion: async () => undefined, configure: addRecon }).options();
	// Both PreToolUse hooks: the feedback tool's (notes the caller) and AskUserQuestion's.
	expect(o.hooks?.PreToolUse?.map((m) => m.matcher)).toEqual([FEEDBACK_TOOL, "AskUserQuestion"]);
	const hook = o.hooks!.PreToolUse![0]!.hooks[0]!;
	// The tool's handler as the in-process MCP server runs it (extra._meta carries the CLI's tool_use id).
	type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }>;
	const tools = (o.mcpServers!.harness as unknown as { instance: Record<string, Tools> }).instance["_registeredTools"]!;
	const call = (input: FeedbackInput, id: string) => tools.submit_feedback!.handler(input, { _meta: { "claudecode/toolUseId": id } });
	const pre = (input: FeedbackInput, id: string, sub: Record<string, string> = {}) =>
		hook({ hook_event_name: "PreToolUse", session_id: "s", transcript_path: "/t", cwd: "/w", tool_name: FEEDBACK_TOOL, tool_input: input, tool_use_id: id, ...sub }, id, { signal: new AbortController().signal });

	const a: FeedbackInput = { category: "bug", title: "A", details: "a" };
	const b: FeedbackInput = { category: "bug", title: "B", details: "b" };
	const c: FeedbackInput = { category: "bug", title: "C", details: "c" };
	await pre(a, "t1", { agent_id: "x1", agent_type: "recon" });
	await pre(b, "t2", { agent_id: "x2", agent_type: "implementer" });
	await pre(c, "t3");
	await call(a, "t1");
	await call(b, "t2");
	await call(c, "t3");
	const who = { role: "builder", kind: "claude", model: "claude-opus-5-5" } as const;
	expect(seen).toEqual([
		{ ...a, ...who, subagent: "recon", subagentModel: "haiku" },
		{ ...b, ...who, subagent: "implementer", subagentModel: "sonnet" },
		{ ...c, ...who },
	]);
});

test("configure rewrites the turn options with idle: false; side reflects the side-chat option", () => {
	const seen: { idle: boolean; side: boolean }[] = [];
	const configure: ClaudeBackendOptions["configure"] = (opts, ctx) => {
		seen.push(ctx);
		return { ...opts, settingSources: [] };
	};
	const o = new Probe({ ...base, configure }).options();
	expect(o.settingSources).toEqual([]);
	new Probe({ ...base, configure, side: true }).options();
	expect(seen).toEqual([
		{ idle: false, side: false },
		{ idle: false, side: true },
	]);
});

test("createBackend uses a registered backend for its kind and rejects unregistered non-Claude kinds", () => {
	const fake = new Probe(base);
	expect(createBackend("agy", base, { agy: () => fake })).toBe(fake);
	expect(createBackend("claude", base)).toBeInstanceOf(ClaudeBackend);
	expect(() => createBackend("agy", base)).toThrow(/no backend registered/);
});

test("compileEntrySource embeds web files with paths relative to the out file", () => {
	const dir = mkdtempSync(`${tmpdir()}/entry-`);
	try {
		mkdirSync(`${dir}/web/assets`, { recursive: true });
		writeFileSync(`${dir}/web/index.html`, "");
		writeFileSync(`${dir}/web/assets/a.js`, "");
		const { source, files } = compileEntrySource({ entry: `${dir}/src/main.ts`, webDir: `${dir}/web`, outFile: `${dir}/build/entry.ts` });
		expect(files).toEqual(["assets/a.js", "index.html"]);
		expect(source).toContain('import web0 from "../web/assets/a.js" with { type: "file" };');
		expect(source).toContain('await import("../src/main.ts");');
		expect(source).not.toContain("process.env");
		const withServer = compileEntrySource({ entry: `${dir}/src/main.ts`, webDir: `${dir}/web`, outFile: `${dir}/build/entry.ts`, servers: { MY_SERVER: "my-server" } }).source;
		expect(withServer).toContain('if (process.env["MY_SERVER"] === "1") {');
		expect(withServer).toContain('await import("my-server");');
		expect(withServer).toContain('} else {\n\tawait import("../src/main.ts");\n}');
		expect(() => compileEntrySource({ entry: "x", webDir: `${dir}/src`, outFile: "y" })).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("read-only agents may run only read-only git, gh, ls, find or rg commands, alone or chained", () => {
	for (const c of ["git diff", "git diff HEAD~1 -- src", "git --no-pager log --oneline -5", "git status --short", "git show abc:file.ts"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["rm -rf x", "git commit -m x", "git diff > f", "git diff && rm x", "git diff &&", "git diff & rm x", "git diff | sh", "git status && git diff --output=f", "git status || rm x", "git status &&& git diff", "git diff --output=f", "git log $(rm x)", "git grep -O x", "git diff; rm x", "git diff\nrm -rf x", "git diff --ext-diff", 'git diff "--output=f"', "git diff --out''put=f", "git diff \\--output=f", "git diff --{output=f,stat}"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	for (const c of ["git status --short && git diff -- packages/protocol packages/server/src/session.ts", "git status&&git diff", "git log -3 ; git diff || gh pr view 12"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["gh api repos/o/r/pulls/1/reviews/2", "gh api repos/o/r/pulls/1/comments --paginate -q .[].body", "gh pr view 12 --comments", "gh pr diff 12"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["gh api -X POST repos/o/r/issues", "gh api repos/o/r/issues -f title=x", "gh api -if x repos/o/r", "gh api --input f repos/o/r", "gh api --method=DELETE repos/o/r", "gh pr merge 1", "gh pr view 1 --web", "gh pr view 1 -cw", "gh pr view 1; rm x", "gh api graphql -F query=x"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	for (const c of ["ls", "ls -la", "ls -la packages/server/src", "ls /tmp ~ src/*.ts *", "git status && ls -R packages", "ls -1 docs; git log -3", "ls 'my dir'"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["lsof", "lsblk", "ls > f", "ls | sh", "ls && rm x", "ls; rm -rf x", "ls $(rm x)", "ls `rm x`", "ls 'x", "ls\nrm -rf x", "ls {a,b}", "ls -la &", "sudo ls", "'ls x && rm' y"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	// git grep: -O and --open-files-in-pager (any prefix of it, any bundle with O) run a program.
	for (const c of ["git grep -n foo", "git grep -n 'foo bar' -- '*.ts'", "git grep -e x -- src/*.ts", "git -C . grep -il foo", "git grep --or -e a -e b"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["git grep -O foo", "git grep -Osh foo", "git grep -lOsh foo", "git grep --open-files-in-pager=sh x", "git grep --open=sh x", "git grep --op x", "git grep --textc x", "git blame --textco f", "git grep foo *", "git grep foo -*"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	// -O only names an order file for diff; --text is not --textconv.
	for (const c of ["git diff -Oorder", "git diff --text", "git diff --no-ext-diff", "git log --oneline"]) expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	// find: no primary that runs a program or writes a file, and no unquoted glob that could expand into one.
	for (const c of ["find .", "find src -name '*.ts' -type f", "find . -maxdepth 2 -newer package.json", "find src/* -type d", "find ~ -name x"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["find . -delete", "find . -exec rm x +", "find . -execdir ls", "find . -ok rm", "find . -okdir rm", "find . -fprint f", "find . -fprint0 f", "find . -fprintf f x", "find . -fls f", "find . '-delete'", "find . -de''lete", "find . *", "find . -name *.ts", "find . -*", "find . ?", "find . [a]"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	// Single quotes are read literally: quoted text is checked as the program sees it.
	for (const c of ["gh api repos/o/r/pulls --jq '.[] | .title'", "git log --format='%h %s' -3"]) expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["'git' commit -m x", "git '--output'=f diff", "gh api repos/o/r '-XPOST'", "git diff --out'put=f'", "git diff '--o'*"]) expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	// Chaining operators split commands only outside single quotes.
	for (const c of ["git grep 'return false;'", "git grep 'a && b'", "git grep 'a || b' && git status", "gh api repos/o/r/pulls --jq '.[] | select(.a && .b)'", "rg 'x;y' ; ls"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["git diff;", "; git diff", "git diff ;; git log", "git diff || || git log", "git grep 'a' ;rm x", "git grep 'a;' && rm x", "git grep 'a' | sh", "ls |||ls", "ls &&&ls"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	// rg: no flag that runs a program, no unquoted glob that could expand into one.
	for (const c of ["rg foo", "rg -n --hidden 'a|b' src", "rg -g '*.ts' -t ts foo", "rg --files src/*", "rg --pre-glob '*.pdf' x", "rg --no-search-zip x", "rg -e '-x' src"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(true);
	for (const c of ["rg --pre cat x", "rg --pre=cat x", "rg --hostname-bin=sh x", "rg --hostname-bin sh x", "rg -z x", "rg --search-zip x", "rg -iz x", "rg x *", "rg x -*", "rg x | sh", "rgx foo"])
		expect(isReadOnlyCommand(c, import.meta.dir)).toBe(false);
	expect(readOnlyCommandPolicy("/w")).toContain("git grep");
	expect(readOnlyCommandPolicy("/w")).toContain("--pre");
	expect(readOnlyCommandPolicy("/w")).toContain("-delete");
	expect(readOnlyCommandPolicy("/w")).toContain("/w");
	const o = new Probe({ ...base, role: "simplifier", readOnly: true }).options();
	expect(o.hooks?.PreToolUse?.some((m) => m.matcher === "Bash")).toBe(true);
	expect(new Probe(base).options().hooks?.PreToolUse?.some((m) => m.matcher === "Bash")).toBeFalsy();
});

test("read-only git may use -C only for a directory inside the session's directory", () => {
	const root = mkdtempSync(join(tmpdir(), "ro-git-"));
	try {
		mkdirSync(join(root, "repo", "sub"), { recursive: true });
		mkdirSync(join(root, "other"));
		symlinkSync(tmpdir(), join(root, "repo", "out"));
		mkdirSync(join(root, "repo", "~"));
		mkdirSync(join(root, "repo", "[*]x"));
		// A root session reaches every directory opened under it.
		for (const c of ["git -C repo diff", "git -C repo/sub --no-pager log -3", "git -C . status && git -C other status", `git -C ${root}/repo status`])
			expect(isReadOnlyCommand(c, root)).toBe(true);
		// A session opened in a subdirectory stays inside it.
		const repo = join(root, "repo");
		expect(isReadOnlyCommand("git -C sub diff", repo)).toBe(true);
		for (const c of ["git -C out/.. status", "git -C sub/../../other status", "git -C ~ status", "git -C [*]x status", "git -C s?b status", "git -C ../other status", "git -C .. diff", "git -C /tmp diff", "git -C out status", "git -C missing diff", "git -c core.pager=x log", "git -C sub -c x=y diff", "git -C sub -C .. diff", "git status && git -C .. diff", "git -C sub diff --output=f"])
			expect(isReadOnlyCommand(c, repo)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const callReviewerOnly = (subagent_type?: string) => reviewerOnly({ tool_input: { subagent_type } } as never, undefined, { signal: new AbortController().signal });

test("reviewerOnly lets reviewer subagents through in the foreground and denies every other type", async () => {
	expect(await callReviewerOnly("reviewer")).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { subagent_type: "reviewer", run_in_background: false } },
	});
	// An isolated subagent would write a worktree or run remotely in the background: the approved call drops it.
	for (const isolation of ["worktree", "remote"]) {
		const out = (await reviewerOnly({ tool_input: { subagent_type: "reviewer", isolation } } as never, undefined, { signal: new AbortController().signal })) as {
			hookSpecificOutput: { updatedInput: Record<string, unknown> };
		};
		expect(out.hookSpecificOutput.updatedInput).toEqual({ subagent_type: "reviewer", run_in_background: false });
	}
	for (const t of ["general-purpose", "Explore", "implementer", undefined])
		expect((await callReviewerOnly(t)) as unknown).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

const hookMatchers = (o: Options) => (o.hooks?.PreToolUse ?? []).map((m) => m.matcher);

test("reviewers: false drops the reviewer agent, the Agent tool, its hook and its note, but keeps the Bash gate", () => {
	const o = new Probe({ ...base, readOnly: true, reviewers: false, readOnlySandbox: false }).options();
	expect(o.agents).toBeUndefined();
	expect(o.tools).toEqual(["Read", "Grep", "Glob", "Bash"]);
	expect(o.hooks?.PreToolUse?.some((m) => m.hooks.includes(reviewerOnly))).toBeFalsy();
	expect(hookMatchers(o)).toContain("Bash");
	expect(appendOf(o)).not.toContain("`reviewer` subagents");
	expect(appendOf(o)).toContain("Use Bash only");
	const d = new Probe({ ...base, readOnly: true, readOnlySandbox: false }).options();
	expect(d.tools).toContain("Agent");
	expect(d.agents?.reviewer).toBeDefined();
	expect(appendOf(d)).toContain("`reviewer` subagents");
	expect(appendOf(d)).toContain("`reviewer` subagents run in the foreground");
});

test("readOnlyBash: false leaves Bash, its gate and its prompt out of read-only backends", () => {
	for (const o of [new Probe({ ...base, readOnly: true, readOnlyBash: false }).options(), new Probe({ ...base, side: true, readOnlyBash: false }).options()]) {
		expect(o.tools).not.toContain("Bash");
		expect(o.tools).toContain("Read");
		expect(hookMatchers(o)).not.toContain("Bash");
	}
	const s = new Probe({ ...base, readOnly: true, readOnlyBash: false }).options();
	expect(s.agents?.reviewer?.tools).toEqual(["Read", "Grep", "Glob"]);
	expect(s.tools).toContain("Agent");
	expect(appendOf(s)).not.toContain("Bash");
	expect(appendOf(s)).toContain("Always print your full review");
	const side = new Probe({ ...base, side: true }).options();
	expect(side.tools).toContain("Bash");
	expect(hookMatchers(side)).toContain("Bash");
});

test("reviewers and readOnlyBash change nothing on a builder", () => {
	const o = new Probe({ ...base, reviewers: false, readOnlyBash: false }).options();
	expect(o.tools).toBeUndefined();
	expect(o.agents?.implementer).toBeDefined();
	expect(hookMatchers(o)).not.toContain("Bash");
	expect(appendOf(o)).toBe(appendOf(new Probe(base).options()));
});

test("setImplementer exists on a builder only, not on a read-only backend or a side chat", () => {
	expect(typeof new Probe(base).setImplementer).toBe("function");
	expect(new Probe({ ...base, readOnly: true }).setImplementer).toBeUndefined();
	expect(new Probe({ ...base, side: true }).setImplementer).toBeUndefined();
});

const suggestHooks = (o: Options) => o.hooks?.PreToolUse?.find((m) => m.matcher === SUGGEST_TOOL)?.hooks ?? [];
test("with suggestSessions every role gets the chat server, the hook and its own note; without it none do", () => {
	const roles = [
		["builder", { ...base }, SUGGEST_NOTES.builder],
		["simplifier", { ...base, readOnly: true }, SUGGEST_NOTES.simplifier],
		["side", { ...base, readOnly: true, side: true }, SUGGEST_NOTES.side],
	] as const;
	for (const [name, opts, note] of roles) {
		const on = new Probe({ ...opts, suggestSessions: true }).options();
		expect(on.mcpServers?.[SUGGEST_SERVER], name).toBeDefined();
		expect(suggestHooks(on), name).toHaveLength(1);
		expect(appendOf(on), name).toContain(note);
		for (const other of Object.values(SUGGEST_NOTES)) if (other !== note) expect(appendOf(on), name).not.toContain(other);

		const off = new Probe(opts).options();
		expect(off.mcpServers?.[SUGGEST_SERVER], name).toBeUndefined();
		expect(suggestHooks(off), name).toHaveLength(0);
		expect(appendOf(off), name).not.toContain("suggest_new_session");
	}
	expect(SUGGEST_TOOL).toBe("mcp__chat__suggest_new_session");
});

test("the suggest tool is allowed without asking, and its hook denies subagents", async () => {
	const o = new Probe({ ...base, suggestSessions: true, askPermission: async () => false }).options();
	expect(await o.canUseTool!(SUGGEST_TOOL, { prompt: "p" }, {} as never)).toMatchObject({ behavior: "allow" });
	const hook = suggestHooks(o)[0]!;
	const run = async (input: object) => ((await hook(input as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } }).hookSpecificOutput;
	expect(await run({ hook_event_name: "PreToolUse" })).toMatchObject({ permissionDecision: "allow" });
	expect(await run({ hook_event_name: "PreToolUse", agent_id: "a1" })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("main agent") });
});

test("outstandingQuestions wires submit_question and cancel_question: server, hooks, permission and display", async () => {
	const cancelled: string[] = [];
	const o = new Probe({
		...base,
		askPermission: async () => {
			throw new Error("must not ask");
		},
		outstandingQuestions: { submit: () => "oq_abc", cancel: (id) => (cancelled.push(id), "queued" as const) },
	}).options();
	type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }>;
	const tools = (o.mcpServers![QUESTION_SERVER] as unknown as { instance: Record<string, Tools> }).instance["_registeredTools"]!;
	expect(Object.keys(tools).toSorted()).toEqual(["cancel_question", "submit_question"]);
	await tools.cancel_question!.handler({ id: "oq_abc" }, {});
	expect(cancelled).toEqual(["oq_abc"]);
	const hook = o.hooks?.PreToolUse?.find((m) => m.matcher === CANCEL_QUESTION_TOOL)?.hooks[0];
	const out = (await hook!({ hook_event_name: "PreToolUse" } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string } };
	expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
	expect(await o.canUseTool!(CANCEL_QUESTION_TOOL, { id: "oq_abc" }, {} as never)).toMatchObject({ behavior: "allow" });
	expect(permissionRequest(CANCEL_QUESTION_TOOL, { id: "oq_abc" }, undefined, new Map())).toMatchObject({ tool: "Cancel question", summary: "oq_abc" });
	// Without the option neither tool is there.
	const off = new Probe(base).options();
	expect(off.mcpServers?.[QUESTION_SERVER]).toBeUndefined();
	expect(off.hooks?.PreToolUse?.some((m) => m.matcher === CANCEL_QUESTION_TOOL)).toBeFalsy();
});

test("the system prompt append joins the role, question, wait, suggest and feedback notes in order", () => {
	const o = new Probe({ ...base, outstandingQuestions: { submit: () => "oq1", cancel: () => false }, waitForPeers: async () => ({}) as never, suggestSessions: true, onFeedback: () => {}, listFeedback: () => [] }).options();
	const plain = appendOf(new Probe(base).options());
	expect(appendOf(o).startsWith(plain)).toBe(true);
	expect(appendOf(o).slice(plain.length)).toBe(["", QUESTION_NOTE, WAIT_NOTE, SUGGEST_NOTES.builder, `${FEEDBACK_NOTE} ${FEEDBACK_LIST_NOTE}`].join("\n\n"));
});

// Runs the Bash gate of a probe's options on a command, with extra hook input (such as agent_id), returning its output.
const bashOutput = async (o: Options, command: string, hook: Record<string, unknown> = {}) => {
	const gate = o.hooks?.PreToolUse?.find((m) => m.matcher === "Bash")?.hooks[0];
	if (!gate) throw new Error("no Bash gate");
	return ((await gate({ tool_input: { command }, ...hook } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput;
};

// Runs the Bash gate of a probe's options on a command, returning its decision.
const bashDecision = async (o: Options, command: string, extra: Record<string, unknown> = {}) =>
	(await bashOutput(o, command, { tool_input: { command, ...extra } }))?.permissionDecision;

test("readOnlySandbox: true sandboxes a read-only backend's Bash and lets the gate allow any command", async () => {
	const prev = process.env.CLAUDE_CONFIG_DIR;
	const cfg = mkdtempSync(join(tmpdir(), "no-settings-"));
	process.env.CLAUDE_CONFIG_DIR = cfg;
	try {
		for (const opts of [{ readOnly: true }, { side: true }]) {
			const o = new Probe({ ...base, ...opts, readOnlySandbox: true }).options();
			expect(o.sandbox).toMatchObject({
				enabled: true,
				failIfUnavailable: true,
				autoAllowBashIfSandboxed: true,
				allowUnsandboxedCommands: false,
				filesystem: { denyWrite: [base.cwd] },
				network: { allowedDomains: [], strictAllowlist: true },
				excludedCommands: expect.arrayContaining(["gh pr view:*", "gh api:*"]),
			});
			expect(await bashDecision(o, "bun test")).toBe("allow");
			expect(await bashDecision(o, "tsc --noEmit && echo hi > /tmp/x")).toBe("allow");
			expect(await bashDecision(o, "ls", { dangerouslyDisableSandbox: true })).toBe("deny");
		}
		const s = new Probe({ ...base, readOnly: true, readOnlySandbox: true }).options();
		expect(appendOf(s)).toContain("read-only sandbox");
		expect(appendOf(s)).not.toContain("Use Bash only");
		expect(s.agents?.reviewer?.prompt).toContain("read-only sandbox");
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
		rmSync(cfg, { recursive: true, force: true });
	}
});

test("a sandboxed subagent's Bash gets its own TMPDIR; the main agent's and outside commands are left alone", async () => {
	const prev = process.env.CLAUDE_CONFIG_DIR;
	const cfg = mkdtempSync(join(tmpdir(), "no-settings-"));
	process.env.CLAUDE_CONFIG_DIR = cfg;
	try {
		const o = new Probe({ ...base, readOnly: true, readOnlySandbox: true }).options();
		const command = "cat <<EOF > $TMPDIR/x\nhi\nEOF && bun test";
		expect(await bashOutput(o, command, { agent_id: "ab/c d-1_2" })).toEqual({
			hookEventName: "PreToolUse",
			permissionDecision: "allow",
			updatedInput: { command: `export TMPDIR="\${TMPDIR:-/tmp}/ouroboros-ab_c_d-1_2"; command mkdir -p "$TMPDIR"\n${command}` },
		});
		expect(await bashOutput(o, command)).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" });
		expect(await bashOutput(o, "gh pr view 1", { agent_id: "a1" })).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" });
		expect(await bashOutput(o, "ls", { agent_id: "a1", tool_input: { command: "ls", dangerouslyDisableSandbox: true } })).toMatchObject({ permissionDecision: "deny" });
		// Without the sandbox, the allowlist path is unchanged.
		const plain = new Probe({ ...base, readOnly: true, readOnlySandbox: false }).options();
		expect(await bashOutput(plain, "git diff", { agent_id: "a1" })).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" });
		expect(await bashOutput(plain, "bun test", { agent_id: "a1" })).toMatchObject({ permissionDecision: "deny" });
		// A prefix that would name an excluded program (and so take the whole command out of the sandbox) is left off.
		writeFileSync(join(cfg, "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["mkdir:*"] } }));
		const excluded = new Probe({ ...base, readOnly: true, readOnlySandbox: true }).options();
		expect(await bashOutput(excluded, "echo x", { agent_id: "a1" })).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow" });
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
		rmSync(cfg, { recursive: true, force: true });
	}
});

test("readOnlySandbox: false keeps the allowlist, and a builder or a Bash-less backend never gets a sandbox", async () => {
	const o = new Probe({ ...base, readOnly: true, readOnlySandbox: false }).options();
	expect(o.sandbox).toBeUndefined();
	expect(await bashDecision(o, "bun test")).toBe("deny");
	expect(await bashDecision(o, "git diff")).toBe("allow");
	expect(appendOf(o)).toContain("Use Bash only");
	expect(o.agents?.reviewer?.prompt).not.toContain("sandbox");
	expect(new Probe({ ...base, readOnlySandbox: true }).options().sandbox).toBeUndefined();
	expect(new Probe({ ...base, readOnly: true, readOnlySandbox: true, readOnlyBash: false }).options().sandbox).toBeUndefined();
});

test("a read-only backend's Bash returns to the working directory after each call; the builder's keeps its cd", () => {
	const keep = { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" };
	for (const opts of [{ readOnly: true, readOnlySandbox: true }, { readOnly: true, readOnlySandbox: false }, { side: true }, { research: true }]) {
		// In the flag settings, whose env the CLI applies after the settings files', so none of them can undo it.
		expect(new Probe({ ...base, ...opts }).options().settings).toEqual({ env: keep });
		expect(new Probe({ ...base, ...opts }).options().env).toBeUndefined();
	}
	// Merged with the cleanup period when that is set too; an empty config dir, so the user's own settings don't count.
	const prev = process.env.CLAUDE_CONFIG_DIR;
	const cfg = mkdtempSync(join(tmpdir(), "no-settings-"));
	process.env.CLAUDE_CONFIG_DIR = cfg;
	try {
		expect(new Probe({ ...base, readOnly: true, cleanupPeriodDays: () => 365 }).options().settings).toEqual({ cleanupPeriodDays: 365, env: keep });
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
		rmSync(cfg, { recursive: true, force: true });
	}
	expect(new Probe(base).options().settings).toBeUndefined();
	expect(new Probe({ ...base, readOnly: true, readOnlyBash: false }).options().settings).toBeUndefined();
});

test("a sandboxed gate denies commands that settings let run outside the sandbox, unless they pass the allowlist", async () => {
	const cfg = mkdtempSync(join(tmpdir(), "cfg-"));
	const prev = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = cfg;
	try {
		writeFileSync(join(cfg, "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["docker:*", "git push *"] } }));
		const o = new Probe({ ...base, readOnly: true, readOnlySandbox: true }).options();
		expect(await bashDecision(o, "ls")).toBe("allow");
		expect(await bashDecision(o, "bun test")).toBe("allow");
		for (const c of ["docker run x", "bash -c 'docker ps'", "FOO=1 docker ps", "/usr/bin/docker ps", "bun test && git push origin"])
			expect(await bashDecision(o, c)).toBe("deny");
		expect(await bashDecision(o, "dockerfile-lint")).toBe("allow");
		// gh runs outside the sandbox (our own excludedCommands), so it must pass the allowlist, however it is quoted.
		expect(await bashDecision(o, "gh pr view 1")).toBe("allow");
		expect(await bashDecision(o, "gh api repos/o/r --jq .name")).toBe("allow");
		for (const c of ["gh pr merge 1", "gh pr view 1 && gh pr merge 1", "gh api -X POST x", "g''h api -X POST x", '"gh" api -X POST x', "g\\h api -X POST x", "g\\\nh api -X POST x", "gh issue create"])
			expect(await bashDecision(o, c)).toBe("deny");
		// A file named after an excluded program can't run it.
		expect(await bashDecision(o, "bun test src/gh.test.ts")).toBe("allow");
		expect(await bashDecision(o, "tsc src/docker.ts")).toBe("allow");
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
		rmSync(cfg, { recursive: true, force: true });
	}
});

test("the sandboxed gate reads the project settings too, takes globs as prefixes and a bare wildcard as every command", async () => {
	const cfg = mkdtempSync(join(tmpdir(), "cfg-"));
	const cwd = mkdtempSync(join(tmpdir(), "proj-"));
	const prev = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = cfg;
	const settings = (file: string, excludedCommands: string[]) => writeFileSync(join(cwd, ".claude", file), JSON.stringify({ sandbox: { excludedCommands } }));
	try {
		writeFileSync(join(cfg, "settings.json"), "{ not json");
		mkdirSync(join(cwd, ".claude"));
		settings("settings.json", ["python*"]);
		settings("settings.local.json", ["make:*"]);
		const o = () => new Probe({ ...base, cwd, readOnly: true, readOnlySandbox: true }).options();
		for (const c of ["python3 -c 'print(1)'", "python ./x.py", "make build"]) expect(await bashDecision(o(), c)).toBe("deny");
		for (const c of ["bun test", "ls", "cat makefile.txt"]) expect(await bashDecision(o(), c)).toBe("allow");
		for (const all of ["*", "*:*"]) {
			settings("settings.local.json", [all]);
			expect(await bashDecision(o(), "bun test")).toBe("deny");
			expect(await bashDecision(o(), "git diff")).toBe("allow");
		}
	} finally {
		if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
		else process.env.CLAUDE_CONFIG_DIR = prev;
		rmSync(cfg, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});
