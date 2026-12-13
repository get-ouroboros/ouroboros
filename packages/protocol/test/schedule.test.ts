import { expect, test } from "bun:test";
import { countdownText, describeCron, formatSeconds, parseScheduleInput, scheduleSummary } from "../src/schedule.ts";

test("parses a timer and a cron", () => {
	expect(parseScheduleInput({ DurationSeconds: 8, Prompt: "timer check", TimerCondition: "never" })).toEqual({ kind: "timer", seconds: 8, prompt: "timer check", rest: {} });
	const c = parseScheduleInput({ CronExpression: "* * * * *", MaxIterations: 1, Prompt: "cron check", Extra: 1 });
	expect(c).toEqual({ kind: "cron", cron: "* * * * *", maxRuns: 1, prompt: "cron check", rest: { Extra: 1 } });
});

test("accepts string numbers, bools and quoted strings", () => {
	const t = parseScheduleInput({ DurationSeconds: "8", Prompt: '"timer check"', TimerCondition: "any" });
	expect(t).toMatchObject({ kind: "timer", seconds: 8, prompt: "timer check", until: "any" });
	const c = parseScheduleInput({ CronExpression: "@hourly", MaxIterations: "3", IsDaemon: "true", ExactTiming: "false" });
	expect(c).toMatchObject({ kind: "cron", maxRuns: 3, daemon: true, exact: false });
});

test("a positive DurationSeconds wins over a cron; zero yields the cron", () => {
	const t = parseScheduleInput({ DurationSeconds: 5, CronExpression: "* * * * *", IsDaemon: true });
	expect(t).toEqual({ kind: "timer", seconds: 5, rest: { CronExpression: "* * * * *", IsDaemon: true } });
	const c = parseScheduleInput({ DurationSeconds: 0, CronExpression: "*/5 * * * *", Prompt: "p" });
	expect(c).toEqual({ kind: "cron", cron: "*/5 * * * *", prompt: "p", rest: {} });
	expect(parseScheduleInput({ DurationSeconds: 3, IsDaemon: true })).toMatchObject({ kind: "timer", rest: { IsDaemon: true } });
});

test("TimerCondition any is case-insensitive", () => {
	expect(parseScheduleInput({ DurationSeconds: 3, TimerCondition: "ANY" })).toMatchObject({ until: "any" });
});

test("rejects unusable input", () => {
	expect(parseScheduleInput(undefined)).toBeUndefined();
	expect(parseScheduleInput({ Prompt: "x" })).toBeUndefined();
	expect(parseScheduleInput({ DurationSeconds: "soon" })).toBeUndefined();
	expect(parseScheduleInput([])).toBeUndefined();
});

test("describeCron", () => {
	expect(describeCron("* * * * *")).toBe("every minute");
	expect(describeCron("*/5 * * * *")).toBe("every 5 minutes");
	expect(describeCron("15 * * * *")).toBe("hourly at :15");
	expect(describeCron("0 */2 * * *")).toBe("every 2 hours");
	expect(describeCron("30 9 * * *")).toBe("daily at 09:30");
	expect(describeCron("0 9 * * 1-5")).toBe("weekdays at 09:00");
	expect(describeCron("0 9 * * 1")).toBe("every Monday at 09:00");
	expect(describeCron("0 9 * * 7")).toBe("every Sunday at 09:00");
	expect(describeCron("@daily")).toBe("daily");
	expect(describeCron("@every 30m")).toBe("every 30m");
	expect(describeCron("CRON_TZ=Europe/Zurich 0 9 * * *")).toBe("daily at 09:00 (Europe/Zurich)");
	expect(describeCron("0 9 1 * *")).toBeUndefined();
	expect(describeCron("nonsense")).toBeUndefined();
});

test("formatSeconds", () => {
	expect(formatSeconds(8)).toBe("8 s");
	expect(formatSeconds(90)).toBe("1 min 30 s");
	expect(formatSeconds(600)).toBe("10 min");
	expect(formatSeconds(5400)).toBe("1 h 30 min");
	expect(formatSeconds(7200)).toBe("2 h");
});

test("scheduleSummary", () => {
	expect(scheduleSummary({ DurationSeconds: 8, Prompt: "timer  check\n" })).toBe("In 8 s: timer check");
	expect(scheduleSummary({ CronExpression: "* * * * *", MaxIterations: 1, Prompt: "cron check" })).toBe("Every minute, once: cron check");
	expect(scheduleSummary({ CronExpression: "0 9 1 * *", MaxIterations: 4 })).toBe("Cron 0 9 1 * *, 4 times");
	expect(scheduleSummary({ DurationSeconds: 5, Prompt: "x".repeat(200) })).toHaveLength(100);
});

test("scheduleSummary of a non-schedule", () => {
	expect(scheduleSummary({ Prompt: "x" })).toBeUndefined();
});

test("countdownText", () => {
	expect(countdownText(7000)).toBe("fires in 0:07");
	expect(countdownText(725000)).toBe("fires in 12:05");
	expect(countdownText(3723000)).toBe("fires in 1:02:03");
	expect(countdownText(-5)).toBe("fires in 0:00");
	expect(countdownText(65000, "Wakes up in")).toBe("Wakes up in 1:05");
});
