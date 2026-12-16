// Pull requests a session's agents created: a chip in the header (newest PR, "+N" menu for the rest) and a sidebar icon.

import type { SessionPullRequest } from "@get-ouroboros/ouroboros-protocol";
import { el, icon } from "./dom.ts";
import s from "./pullRequests.module.css";

type Pr = SessionPullRequest;

const STATES = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" } as const;
const REVIEWS = { approved: "Approved", changes_requested: "Changes requested", review_required: "Review required" } as const;

/** Git pull request glyph (16x16, stroked like the other icons). */
const PR_ICON = { d: "M4 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM4 5.5v5M4 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM12 10.5V6a2 2 0 0 0-2-2H8.5M10 2.5 8.5 4 10 5.5" };

/** The PR's state for styling: its state, or "unknown" until it could be read. */
export const prState = (pr: Pr): keyof typeof STATES | "unknown" => (pr.state && pr.state in STATES ? pr.state : "unknown");

/** The chip's text: "#123". */
export const prLabel = (pr: Pr) => `#${pr.number}`;

/** "owner/repo#123: Title (Open, Approved)": the title, state and review each only when known. */
export function prTooltip(pr: Pr): string {
	const info = [pr.state && STATES[pr.state], pr.review && REVIEWS[pr.review]].filter(Boolean).join(", ");
	return `${pr.repo}#${pr.number}${pr.title ? `: ${pr.title}` : ""}${info ? ` (${info})` : ""}`;
}

/** The tooltip for a session's PRs (oldest first): the newest one's, then the others, newest first. */
export function prsTooltip(prs: Pr[]): string {
	return prs.toReversed().map(prTooltip).join("\n");
}

/** The sidebar's PR icon for a session row, coloured by the newest PR's state. */
export function prBadge(prs: Pr[]): HTMLElement {
	const newest = prs[prs.length - 1]!;
	const badge = el("span", s.badge);
	badge.dataset.state = prState(newest);
	badge.title = prsTooltip(prs);
	badge.setAttribute("aria-label", `${prs.length} pull request${prs.length === 1 ? "" : "s"}`);
	badge.append(icon(PR_ICON));
	return badge;
}

function prLink(pr: Pr, cls: string): HTMLAnchorElement {
	const a = el("a", cls);
	a.href = pr.url;
	a.target = "_blank";
	a.rel = "noopener noreferrer";
	a.dataset.state = prState(pr);
	a.title = prTooltip(pr);
	return a;
}

let host: HTMLElement | undefined;
let closeMenu: (() => void) | undefined;
/** The PRs on show, so a state update that leaves them as they were keeps an open menu open. */
let shown: string | undefined;

/** Shows the session's PRs in the header, after the heading; hides the chip when there are none. */
export function renderPullRequests(prs: Pr[] | undefined) {
	const key = JSON.stringify(prs?.length ? prs.map((pr) => [pr.url, pr.title, pr.state, pr.review]) : null);
	if (host && key === shown) return;
	shown = key;
	if (!host) {
		host = el("span", s.chip);
		document.querySelector("#top h1")?.after(host);
		document.addEventListener("click", (e) => {
			if (!host?.contains(e.target as Node)) closeMenu?.();
		});
		document.addEventListener("keydown", (e) => {
			if (e.key === "Escape") closeMenu?.();
		});
	}
	closeMenu = undefined;
	host.replaceChildren();
	host.hidden = !prs?.length;
	if (!prs?.length) return;
	const newest = prs[prs.length - 1]!;
	const link = prLink(newest, s.link);
	link.append(icon(PR_ICON), el("span", null, prLabel(newest)));
	host.append(link);
	if (prs.length < 2) return;
	const more = el("button", s.more, `+${prs.length - 1}`);
	more.type = "button";
	more.title = prsTooltip(prs);
	more.setAttribute("aria-haspopup", "true");
	more.setAttribute("aria-expanded", "false");
	const menu = el("div", s.menu);
	menu.hidden = true;
	for (const pr of prs.toReversed()) {
		const item = prLink(pr, s.item);
		item.append(icon(PR_ICON), el("span", s.itemText, prTooltip(pr)));
		menu.append(item);
	}
	const toggle = (open: boolean): void => {
		menu.hidden = !open;
		more.setAttribute("aria-expanded", String(open));
	};
	closeMenu = () => toggle(false);
	more.addEventListener("click", () => toggle(!!menu.hidden));
	host.append(more, menu);
}
