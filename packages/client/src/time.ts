// Timestamps on transcript events: a short label ("14:32", "Dec 6, 14:32" on another day) and a full tooltip.

const clock = (d: Date, locale?: string) => d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });

/** The label for an event time (the time of day when it is on the same day as now, else the date and time) and the
 *  full date and time for a tooltip. Undefined without a usable timestamp (history saved before events carried one). */
export function eventTime(ts: number | undefined, now = new Date(), locale?: string): { text: string; full: string } | undefined {
	if (ts === undefined || !Number.isFinite(ts)) return undefined;
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return undefined;
	const text = d.toDateString() === now.toDateString() ? clock(d, locale) : `${d.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${clock(d, locale)}`;
	return { text, full: d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" }) };
}

/** A tool call's duration: "340ms" (finished calls only), "4.2s", "1m 05s", "2h 03m", "1d 4h". */
export function formatDuration(ms: number, live: boolean): string {
	ms = Math.max(0, ms);
	if (!live && ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
	const s = Math.floor(ms / 1000);
	if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
	const m = Math.floor(s / 60);
	if (m < 1440) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
	return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}
