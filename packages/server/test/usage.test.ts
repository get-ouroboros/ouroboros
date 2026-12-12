import { describe, expect, test } from "bun:test";
import { isLimitSentence, pace, parseAgyUsage, parseLimitError, parseClaudeUsage, resetIn, trajectory, type Usage, usageText, WINDOW_MS } from "@get-ouroboros/ouroboros-protocol/usage";

const NOW = Date.parse("2026-12-02T10:00:00Z");
const H = 3600_000;

const agy = {
	status: "SUCCESS",
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					description: "Models within this group: Gemini 4 Neon, Gemini 4 Flash",
					buckets: [
						{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.78, reset_time: "2026-12-08T08:12:04Z" },
						{ id: "gemini-5h", window: "5h", remaining_fraction: 0.46, reset_time: "2026-12-02T12:05:19Z" },
					],
				},
				{
					name: "Claude and GPT models",
					description: "Models within this group: Claude Opus 5.5, GPT-6",
					buckets: [{ id: "x-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }],
				},
			],
		},
	},
};

describe("parseAgyUsage", () => {
	test("picks the group naming the model and orders windows 5h first", () => {
		const u = parseAgyUsage(agy, "gemini-4-neon-medium")!;
		expect(u.label).toBe("Gemini Models");
		expect(u.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
		expect(u.windows[0]!.usedFraction).toBeCloseTo(0.54);
		expect(u.windows[1]!.resetsAt).toBe(Date.parse("2026-12-08T08:12:04Z"));
		expect(usageText(u)).toBe("5h 54% used · wk 22% used");
	});

	test("matches other groups and treats epoch-0 resets as no active window", () => {
		const u = parseAgyUsage(agy, "claude-opus-5-5")!;
		expect(u.label).toBe("Claude and GPT models");
		expect(u.windows).toEqual([{ window: "5h", usedFraction: 0, resetsAt: undefined }]);
	});

	test("lists every group, the current one first", () => {
		const g = parseAgyUsage(agy, "gemini-4-neon-medium")!.groups!;
		expect(g.map((x) => [x.name, !!x.current])).toEqual([["Gemini Models", true], ["Claude and GPT models", false]]);
		expect(g[0]!.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
		const c = parseAgyUsage(agy, "claude-opus-5-5")!.groups!;
		expect(c.map((x) => [x.name, !!x.current])).toEqual([["Claude and GPT models", true], ["Gemini Models", false]]);
	});

	test("falls back to the first group; rejects junk", () => {
		expect(parseAgyUsage(agy, "mystery-model")!.label).toBe("Gemini Models");
		expect(parseAgyUsage({ status: "ERROR" }, "x")).toBeUndefined();
		expect(parseAgyUsage(null, "x")).toBeUndefined();
	});
});

describe("parseClaudeUsage", () => {
	test("reads 0-100 utilization windows", () => {
		const u = parseClaudeUsage({ rate_limits: { seven_day: { utilization: 22, resets_at: "2026-12-08T00:00:00Z" }, five_hour: { utilization: 54, resets_at: "2026-12-02T12:00:00Z" }, seven_day_opus: null } })!;
		expect(u.windows).toEqual([
			{ window: "5h", usedFraction: 0.54, resetsAt: Date.parse("2026-12-02T12:00:00Z") },
			{ window: "weekly", usedFraction: 0.22, resetsAt: Date.parse("2026-12-08T00:00:00Z") },
		]);
	});

	test("groups: all models first, then per-model weekly limits", () => {
		const r = { rate_limits: { five_hour: { utilization: 54, resets_at: "2026-12-02T12:00:00Z" }, seven_day: { utilization: 22, resets_at: "2026-12-08T00:00:00Z" }, seven_day_opus: { utilization: 40, resets_at: "2026-12-07T00:00:00Z" }, seven_day_sonnet: null } };
		const u = parseClaudeUsage(r, "claude-sonnet-5")!;
		expect(u.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
		expect(u.groups!.map((g) => [g.name, !!g.current])).toEqual([["All models", true], ["Opus", false]]);
		expect(u.groups![1]!.windows).toEqual([{ window: "weekly", usedFraction: 0.4, resetsAt: Date.parse("2026-12-07T00:00:00Z") }]);
		expect(parseClaudeUsage(r, "claude-opus-5-5")!.groups![1]!.current).toBe(true);
	});

	test("model_scoped windows become groups (Fable)", () => {
		const r = { rate_limits: { five_hour: { utilization: 10, resets_at: null }, seven_day_opus: { utilization: 40, resets_at: null }, model_scoped: [{ display_name: "Fable", utilization: 63, resets_at: "2026-12-07T00:00:00Z" }, { display_name: "Opus", utilization: 99, resets_at: null }] } };
		const u = parseClaudeUsage(r, "claude-fable-5-2")!;
		expect(u.groups!.map((g) => [g.name, !!g.current])).toEqual([["All models", true], ["Opus", false], ["Fable", true]]);
		expect(u.groups![2]!.windows).toEqual([{ window: "weekly", usedFraction: 0.63, resetsAt: Date.parse("2026-12-07T00:00:00Z") }]);
	});

	test("Mythos counts against Fable's limit", () => {
		const r = { rate_limits: { five_hour: { utilization: 10, resets_at: null }, model_scoped: [{ display_name: "Fable", utilization: 63, resets_at: null }] } };
		expect(parseClaudeUsage(r, "claude-mythos-5-2")!.groups!.map((g) => [g.name, !!g.current])).toEqual([["All models", true], ["Fable", true]]);
		expect(parseClaudeUsage(r, "mythos")!.groups![1]!.current).toBe(true);
	});

	test("summary text adds the per-model limits the current model uses", () => {
		const r = { rate_limits: { five_hour: { utilization: 54, resets_at: null }, seven_day: { utilization: 22, resets_at: null }, model_scoped: [{ display_name: "Fable", utilization: 63, resets_at: null }] } };
		expect(usageText(parseClaudeUsage(r, "claude-fable-5-2")!)).toBe("5h 54% used · wk 22% used · Fable wk 63% used");
		expect(usageText(parseClaudeUsage(r, "claude-mythos-5-2")!)).toBe("5h 54% used · wk 22% used · Fable wk 63% used");
		expect(usageText(parseClaudeUsage(r, "claude-opus-5-5")!)).toBe("5h 54% used · wk 22% used");
	});

	test("summary text omits Opus and Sonnet per-model weekly limits", () => {
		const r = {
			rate_limits: {
				five_hour: { utilization: 54, resets_at: null },
				seven_day: { utilization: 22, resets_at: null },
				seven_day_opus: { utilization: 40, resets_at: null },
				seven_day_sonnet: { utilization: 35, resets_at: null },
			},
		};
		const opus = parseClaudeUsage(r, "claude-opus-5-5")!;
		expect(opus.groups!.find((g) => g.name === "Opus")!.current).toBe(true);
		expect(usageText(opus)).toBe("5h 54% used · wk 22% used");
		const sonnet = parseClaudeUsage(r, "claude-sonnet-5-5")!;
		expect(sonnet.groups!.find((g) => g.name === "Sonnet")!.current).toBe(true);
		expect(usageText(sonnet)).toBe("5h 54% used · wk 22% used");
	});

	test("a limit group named like an Object.prototype key does not throw", () => {
		const r = { rate_limits: { five_hour: { utilization: 10, resets_at: null }, seven_day_constructor: { utilization: 5, resets_at: null }, model_scoped: [{ display_name: "toString", utilization: 1, resets_at: null }] } };
		expect(parseClaudeUsage(r, "claude-fable-5-2")!.groups!.map((g) => g.name)).toEqual(["All models", "Constructor", "toString"]);
	});

	test("no limits: undefined", () => {
		expect(parseClaudeUsage({ rate_limits: null })).toBeUndefined();
	});

	test("cost-only text", () => {
		expect(usageText({ windows: [], sessionCostUsd: 1.234 })).toBe("$1.23 this session");
	});
});

const win5h = (used: number, elapsedH: number) => ({ window: "5h" as const, usedFraction: used, resetsAt: NOW + WINDOW_MS["5h"] - elapsedH * H });

describe("pace and trajectory", () => {
	test("on pace when the projection stays under the limit", () => {
		expect(pace(win5h(0.3, 2.5), NOW)).toEqual({ level: "ok", projected: 0.6 });
		const u: Usage = { windows: [win5h(0.3, 2.5)] };
		expect(trajectory(u, NOW)).toEqual({ level: "ok", text: "on pace" });
	});

	test("ahead at exactly 100%, limit past it", () => {
		const p = pace(win5h(0.5, 2.5), NOW)!; // projects to exactly 100%
		expect(p.level).toBe("ahead");
		// 93% after 4.5h: the remaining 7% goes in ~20m, before the reset in 30m
		expect(pace(win5h(0.93, 4.5), NOW)!.level).toBe("limit");
	});

	test("limit with time to hit", () => {
		const u: Usage = { windows: [win5h(0.8, 2), { window: "weekly", usedFraction: 0.1, resetsAt: NOW + 5 * 24 * H }] };
		// rate 0.4/h -> remaining 0.2 in 30m, before the 3h reset
		expect(trajectory(u, NOW)).toEqual({ level: "limit", text: "5h limit in ~30m" });
	});

	test("ahead text reports the projection", () => {
		const u: Usage = { windows: [{ window: "weekly", usedFraction: 0.65, resetsAt: NOW + 2 * 24 * H }] };
		// 5 of 7 days elapsed at 65%: ~91% by reset
		expect(trajectory(u, NOW)).toEqual({ level: "ahead", text: "ahead: ~91% by reset" });
	});

	test("too early or no active window", () => {
		expect(pace(win5h(0.1, 0.05), NOW)).toBeUndefined();
		expect(pace({ window: "5h", usedFraction: 0 }, NOW)).toEqual({ level: "ok", projected: 0 });
		expect(pace(win5h(1, 1), NOW)).toEqual({ level: "limit", projected: 1, hitInMs: 0 });
		expect(trajectory({ windows: [win5h(1, 1)] }, NOW)).toEqual({ level: "limit", text: "limit reached", reached: true });
	});

	test("soonest hit wins among limits", () => {
		// 40% after 2 of 7 days: projects to 140%, hit in ~3d.
		const weekly = { window: "weekly" as const, usedFraction: 0.4, resetsAt: NOW + 5 * 24 * H };
		// 93% after 4.5h projects to only ~103%, but is hit in ~20m.
		expect(trajectory({ windows: [win5h(0.93, 4.5), weekly] }, NOW)).toEqual({ level: "limit", text: "5h limit in ~20m" });
		// A limit already reached beats any forecast.
		expect(trajectory({ windows: [win5h(1, 1), weekly] }, NOW)).toEqual({ level: "limit", text: "5h limit reached", reached: true });
	});
});

describe("resetIn", () => {
	test("formats", () => {
		expect(resetIn(20 * 60_000)).toBe("20m");
		expect(resetIn(2 * H + 14 * 60_000)).toBe("2h 14m");
		expect(resetIn(76 * H)).toBe("3d 4h");
		expect(resetIn(10_000)).toBe("1m");
	});
});

describe("per-model (Fable) pace", () => {
	// Fable: 80% used with 3.5 of 7 days elapsed, so it hits the limit before the reset.
	const r = { rate_limits: { five_hour: { utilization: 10, resets_at: new Date(NOW + 4 * H).toISOString() }, model_scoped: [{ display_name: "Fable", utilization: 80, resets_at: new Date(NOW + 84 * H).toISOString() }] } };

	test("header pace counts Fable's limit when the model is Fable", () => {
		const u = parseClaudeUsage(r, "claude-fable-5-2")!;
		expect(trajectory(u, NOW)).toMatchObject({ level: "limit", text: expect.stringMatching(/^Fable wk limit in ~/) });
	});

	test("header pace counts Fable's limit when the model is Mythos", () => {
		expect(trajectory(parseClaudeUsage(r, "claude-mythos-5-2")!, NOW)).toMatchObject({ level: "limit", text: expect.stringMatching(/^Fable wk limit in ~/) });
	});

	test("Fable's limit is ignored for other models but paced on its own", () => {
		const u = parseClaudeUsage(r, "claude-opus-5-5")!;
		expect(trajectory(u, NOW)).toEqual({ level: "ok", text: "on pace" });
		expect(trajectory({ windows: u.groups!.find((g) => g.name === "Fable")!.windows }, NOW)!.level).toBe("limit");
	});
});

describe("parseLimitError", () => {
	test("agy quota error becomes a short reason with reset", () => {
		const msg = 'agy: agy failed: error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14m35s.\nAGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 14m35s.","status":"RESOURCE_EXHAUSTED","error_code":429}';
		expect(parseLimitError(msg)).toEqual({ backend: "agy", reason: "Individual quota reached. Please upgrade your subscription to increase your limits.", resetText: "in 14m35s" });
	});

	test("claude limit messages", () => {
		expect(parseLimitError("Claude turn failed: Claude AI usage limit reached|1700000000")).toEqual({ backend: undefined, reason: "Claude AI usage limit reached", resetAt: 1_700_000_000_000 });
		expect(parseLimitError("Claude turn failed: You've hit your limit · resets 5pm (Europe/London)")).toEqual({ backend: undefined, reason: "You've hit your limit", resetText: "5pm (Europe/London)" });
		expect(parseLimitError("Quota exceeded. Resets in 5 minutes.")).toMatchObject({ reason: "Quota exceeded.", resetText: "in 5 minutes" });
	});

	test("OpenCode's uncoded limit errors", () => {
		expect(parseLimitError("opencode: You have exhausted your capacity on this model.")).toEqual({ backend: "opencode", reason: "You have exhausted your capacity on this model." });
		expect(parseLimitError("opencode: insufficient_quota")).toEqual({ backend: "opencode", reason: "insufficient_quota" });
	});

	test("a long run of word characters is checked in linear time", () => {
		const start = performance.now();
		expect(parseLimitError(`opencode: ${"a".repeat(200_000)}`)).toBeUndefined();
		expect(performance.now() - start).toBeLessThan(200);
	});

	test("isLimitSentence takes a limit sentence, not prose about a limit", () => {
		for (const line of ["Individual quota reached. Resets in 20h38m.", "You've hit your limit · resets 5pm", "Too many requests", "Rate limit exceeded!"]) expect([line, isLimitSentence(line)]).toEqual([line, true]);
		for (const line of ["Quota exceeded: the test never asserts it", "Rate limited, but never retried", "The rate limit path has no test", "You have exhausted your capacity to follow this; split it"]) expect([line, isLimitSentence(line)]).toEqual([line, false]);
	});

	test("other errors are not limit errors", () => {
		expect(parseLimitError("Claude turn failed: ENOENT no such file")).toBeUndefined();
		expect(parseLimitError("context limit exceeded (429 tokens)")).toBeUndefined();
	});
});
