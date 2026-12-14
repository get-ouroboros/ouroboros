import { expect, test } from "bun:test";
import { eventTime, formatDuration } from "../src/time.ts";

const now = new Date(2026, 11, 7, 18, 0);

test("same day shows only the time", () => {
	expect(eventTime(new Date(2026, 11, 7, 14, 32).getTime(), now, "en-GB")?.text).toBe("14:32");
});

test("another day shows the date and time", () => {
	expect(eventTime(new Date(2026, 11, 6, 14, 32).getTime(), now, "en-US")?.text).toBe("Dec 6, 02:32 PM");
});

test("no timestamp shows nothing", () => {
	expect(eventTime(undefined, now)).toBeUndefined();
	expect(eventTime(NaN, now)).toBeUndefined();
});

test("full time includes the year", () => {
	expect(eventTime(new Date(2026, 11, 6, 14, 32).getTime(), now, "en-US")?.full).toContain("2026");
});


test("a finished call under a second shows milliseconds, at least 1ms", () => {
	expect(formatDuration(340, false)).toBe("340ms");
	expect(formatDuration(0, false)).toBe("1ms");
	expect(formatDuration(999.4, false)).toBe("999ms");
});

test("a live call under a second shows tenths of a second", () => {
	expect(formatDuration(340, true)).toBe("0.3s");
	expect(formatDuration(0, true)).toBe("0.0s");
});

test("seconds truncate to one decimal", () => {
	expect(formatDuration(1000, false)).toBe("1.0s");
	expect(formatDuration(4290, false)).toBe("4.2s");
	expect(formatDuration(59_999, false)).toBe("59.9s");
});

test("minutes, hours and days", () => {
	expect(formatDuration(60_000, false)).toBe("1m 00s");
	expect(formatDuration(65_500, true)).toBe("1m 05s");
	expect(formatDuration(3_599_000, false)).toBe("59m 59s");
	expect(formatDuration(3_600_000 + 3 * 60_000, false)).toBe("1h 03m");
	expect(formatDuration(86_400_000 + 4 * 3_600_000, false)).toBe("1d 4h");
});
