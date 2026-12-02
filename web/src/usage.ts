// Pane-header labels for the backend's plan usage and whether it is on pace to hit a limit.

import { formatDuration, trajectory, type Usage, usageText, windowLabel } from "../../src/usage.ts";
import { el } from "./dom.ts";
import s from "./usage.module.css";

export function renderUsage(box: HTMLElement, u: Usage | undefined) {
	box.className = s.usage;
	const text = u ? usageText(u) : "";
	box.hidden = !text;
	if (!u || !text) return box.replaceChildren();
	const now = Date.now();
	const used = el("span", s.used, text);
	const resets = u.windows.map((w) => `${windowLabel(w.window)}: ${Math.round(w.usedFraction * 100)}% used, ${w.resetsAt ? `resets in ${formatDuration(w.resetsAt - now)} (${new Date(w.resetsAt).toLocaleString()})` : "no active window"}`);
	box.title = [u.label, ...resets, u.windows.length ? "" : "Plan limits unavailable; showing this session's cost"].filter(Boolean).join("\n");
	const t = trajectory(u, now);
	if (!t) return box.replaceChildren(used);
	box.replaceChildren(used, el("span", `${s.pace} ${s[t.level]}`, t.text));
}
