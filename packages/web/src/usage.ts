// Pane-header labels for the backend's plan usage and whether it is on pace to hit a limit,
// with a hover/focus popover listing every limit the provider reports.

import { resetIn, trajectory, type Usage, type UsageGroup, type UsageWindow, usageText } from "@get-ouroboros/ouroboros-protocol";
import { el } from "./dom.ts";
import s from "./usage.module.css";

const last = new WeakMap<HTMLElement, { u?: Usage; provider: string; pop: HTMLElement }>();
let seq = 0;

export function renderUsage(box: HTMLElement, u: Usage | undefined, provider: string) {
	box.className = s.usage;
	const text = u ? usageText(u) : "";
	box.hidden = !text;
	if (!u || !text) {
		const l = last.get(box);
		if (l) l.u = undefined;
		box.removeAttribute("tabindex");
		box.removeAttribute("aria-describedby");
		return box.replaceChildren();
	}
	let entry = last.get(box);
	if (!entry) {
		const pop = el("div", s.pop);
		pop.setAttribute("role", "tooltip");
		pop.id = `usage-pop-${++seq}`;
		entry = { pop, provider };
		last.set(box, entry);
		// Keep "resets in" times fresh: re-render only the popover when it is about to show.
		const refresh = () => {
			const l = last.get(box);
			if (l?.u) renderPopover(l.pop, l.u, l.provider);
		};
		box.addEventListener("pointerenter", refresh);
		box.addEventListener("focusin", refresh);
	}
	box.tabIndex = 0;
	const now = Date.now();
	const summary = el("span", s.summary);
	summary.append(el("span", s.used, text));
	const t = trajectory(u, now);
	if (t) summary.append(el("span", `${s.pace} ${s[t.level]}`, t.text));
	const { pop } = entry;
	box.setAttribute("aria-describedby", pop.id);
	renderPopover(pop, u, provider, now);
	entry.u = u;
	entry.provider = provider;
	box.replaceChildren(summary, pop);
}

const WINDOW_NAME = { "5h": "5-hour", weekly: "Weekly" } as const;

function renderPopover(pop: HTMLElement, u: Usage, provider: string, now = Date.now()) {
	const parts: HTMLElement[] = [el("div", s.popHead, provider)];
	if (!u.windows.length) {
		if (u.sessionCostUsd !== undefined) parts.push(el("div", s.popNote, `Plan limits unavailable; this session has cost $${u.sessionCostUsd.toFixed(2)}`));
	} else {
		const hasGroups = !!u.groups?.length;
		const groups: UsageGroup[] = hasGroups ? u.groups! : [{ name: u.label ?? "", windows: u.windows, current: true }];
		for (const g of groups) {
			const sec = el("section", s.group);
			if (g.name) {
				const h = el("div", s.groupHead, g.name);
				if (g.current && hasGroups) h.append(el("span", s.inUse, "in use"));
				sec.append(h);
			}
			for (const w of g.windows) sec.append(row(w, now));
			// Every limit gets its own pace, so a per-model cap (e.g. Fable's weekly) shows how fast it is filling.
			// Skipped once a limit is reached: that window's row already says "Limit reached".
			const t = trajectory({ windows: g.windows }, now);
			if (t && !t.reached) sec.append(el("div", `${s.popPace} ${s[t.level]}`, t.text));
			parts.push(sec);
		}
	}
	if (u.fetchedAt) parts.push(el("div", s.popNote, `Checked ${new Date(u.fetchedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · refreshes every minute`));
	pop.replaceChildren(...parts);
}

function row(w: UsageWindow, now: number): HTMLElement {
	const pct = Math.round(w.usedFraction * 100);
	const r = el("div", s.row);
	if (w.usedFraction >= 1) r.dataset.level = "limit";
	else if (w.usedFraction >= 0.9) r.dataset.level = "warn";
	const top = el("div", s.rowTop);
	top.append(el("span", null, WINDOW_NAME[w.window]), el("span", s.rowPct, `${pct}% used`));
	const bar = el("div", s.bar);
	const fill = el("div", s.barFill);
	fill.style.width = `${Math.min(100, pct)}%`;
	bar.append(fill);
	let reset = "not started";
	if (w.resetsAt !== undefined) {
		const left = w.resetsAt - now;
		const opts: Intl.DateTimeFormatOptions = { weekday: "short", hour: "numeric", minute: "2-digit" };
		if (left > 6 * 24 * 3600_000) Object.assign(opts, { month: "short", day: "numeric" });
		reset = `resets in ${resetIn(left)} · ${new Date(w.resetsAt).toLocaleString(undefined, opts)}`;
		if (w.usedFraction >= 1) reset = `Limit reached · ${reset}`;
	}
	r.append(top, bar, el("div", s.rowReset, reset));
	return r;
}
