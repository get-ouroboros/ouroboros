import { expect, test } from "bun:test";
import { eventTime } from "../src/time.ts";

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
