// Wording for the update checker (pure, so it is unit-tested without a DOM).

import type { UpdateStatus } from "@get-ouroboros/ouroboros-protocol";

/** "3 minutes ago"-style age of a timestamp. */
export function relativeTime(then: number, now = Date.now()): string {
	const sec = Math.max(0, Math.round((now - then) / 1000));
	const units: [number, string][] = [[86400, "day"], [3600, "hour"], [60, "minute"]];
	for (const [size, name] of units) {
		if (sec >= size) {
			const n = Math.round(sec / size);
			return `${n} ${name}${n === 1 ? "" : "s"} ago`;
		}
	}
	return "just now";
}

const MB = 1024 * 1024;

/** Progress line of an install: "Downloading… 45% (98 of 219 MB)", "Verifying…" or "Restarting…". */
export function installText(i: NonNullable<UpdateStatus["installing"]>): string {
	if (i.phase === "verifying") return "Verifying…";
	if (i.phase === "restarting") return "Restarting…";
	const { received, total } = i;
	if (received == null) return "Downloading…";
	if (!total) return `Downloading… ${Math.round(received / MB)} MB`;
	const pct = Math.min(100, Math.floor((received / total) * 100));
	return `Downloading… ${pct}% (${Math.round(received / MB)} of ${Math.round(total / MB)} MB)`;
}

/** The status line (the error is shown separately, in the danger color). */
export function statusText(u: UpdateStatus, now = Date.now()): string {
	if (u.installing) return installText(u.installing);
	if (u.checking) return "Checking…";
	if (u.error) return u.error;
	if (u.available) return u.mode === "source" ? `${u.available.version} has new commits` : `v${u.available.version} is available`;
	if (u.downloaded) return `v${u.downloaded} ready${u.checkedAt ? ` · checked ${relativeTime(u.checkedAt, now)}` : ""}`;
	return u.checkedAt ? `Up to date · checked ${relativeTime(u.checkedAt, now)}` : "Not checked yet";
}

/** The sidebar pill's label: shown while an update is installing, downloaded (waiting for /restart) or available. */
export function badgeLabel(u: UpdateStatus): string | undefined {
	if (u.installing) return "Updating…";
	if (u.downloaded) return "Update ready";
	return u.available ? "Update available" : undefined;
}
