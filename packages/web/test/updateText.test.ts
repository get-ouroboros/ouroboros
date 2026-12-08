import { expect, test } from "bun:test";
import { badgeLabel, installText, relativeTime, statusText } from "../src/updateText.ts";

const MB = 1024 * 1024;

test("installText shows percent and megabytes", () => {
	expect(installText({ phase: "downloading", received: 98 * MB, total: 219 * MB })).toBe("Downloading… 44% (98 of 219 MB)");
	expect(installText({ phase: "downloading" })).toBe("Downloading…");
	expect(installText({ phase: "verifying" })).toBe("Verifying…");
	expect(installText({ phase: "restarting" })).toBe("Restarting…");
});

test("relativeTime", () => {
	expect(relativeTime(1000, 5000)).toBe("just now");
	expect(relativeTime(0, 5 * 60_000)).toBe("5 minutes ago");
	expect(relativeTime(0, 3600_000)).toBe("1 hour ago");
});

test("statusText", () => {
	const base = { current: "1.0.0", mode: "binary" as const };
	expect(statusText({ ...base, checking: true })).toBe("Checking…");
	expect(statusText({ ...base, available: { version: "1.1.0", installable: true } })).toBe("v1.1.0 is available");
	expect(statusText({ ...base, mode: "source", available: { version: "origin/main", installable: false } })).toBe("origin/main has new commits");
	expect(statusText({ ...base, checkedAt: 1 }, 120_001)).toBe("Up to date · checked 2 minutes ago");
});

test("badgeLabel", () => {
	const base = { current: "1.0.0", mode: "binary" as const };
	expect(badgeLabel(base)).toBeUndefined();
	expect(badgeLabel({ ...base, available: { version: "1.1.0", installable: true } })).toBe("Update available");
	expect(badgeLabel({ ...base, installing: { phase: "verifying" } })).toBe("Updating…");
});

test("a downloaded update shows as ready, in the status line and the badge", () => {
	const now = 1_000_000;
	const u = { current: "0.21.0", mode: "binary" as const, downloaded: "0.22.0", checkedAt: now - 300_000 };
	expect(statusText(u, now)).toBe("v0.22.0 ready · checked 5 minutes ago");
	expect(badgeLabel(u)).toBe("Update ready");
	expect(badgeLabel({ ...u, installing: { phase: "downloading" } })).toBe("Updating…");
	expect(badgeLabel({ ...u, downloaded: undefined, available: { version: "0.23.0", installable: true } })).toBe("Update available");
});
