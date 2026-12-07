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
