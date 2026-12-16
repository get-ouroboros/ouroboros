import css from "./messageRail.module.css";
import tr from "./transcript.module.css";
import { isQueued } from "./logFoot.ts";

export type Marker = { kind: "user" | "agent" | "round"; target: HTMLElement; label: string };

const LABEL_MAX = 80;

/** Who a user-side message is from, by its source (set by userMessage in transcript.ts). */
const USER_WHO: Record<string, string> = { question: "Your answers", review: "Your review request" };

function labelOf(who: string, el: HTMLElement | null, fallback = ""): string {
	const text = (el?.textContent ?? "").replace(/\s+/g, " ").trim() || fallback;
	const cut = text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX).trimEnd()}…` : text;
	return `${who}: ${cut}`;
}

const shown = (el: HTMLElement) => el.getClientRects().length > 0;

/**
 * The user messages and agent replies currently shown in the log, in document order. A turn's reply is its first
 * top-level text; a message sent into a running turn sits inside it, and the text after it is a reply of its own.
 * A turn the loop started under a round divider with no message shown (a review round in the reviewer's pane, an
 * apply round in the builder's) gets a marker of its own on that divider, labelled with it (e.g. "Review 1/10").
 * `agent` names the pane's agent in the labels (e.g. "Builder", "Simplifier").
 */
export function findMarkers(log: HTMLElement, agent = "Agent"): Marker[] {
	const out: Marker[] = [];
	const user = (el: HTMLElement) => {
		if (isQueued(el) || !shown(el)) return;
		// The bubble's text (a steer queued for later keeps it in a row with its status), not the time and actions
		// under it; an attachment-only message has no bubble, so its file names stand in.
		const text = el.querySelector<HTMLElement>(`.${tr.user}`) ?? el.querySelector<HTMLElement>(`.${tr.userFiles}`);
		out.push({ kind: "user", target: el, label: labelOf(USER_WHO[el.dataset.source ?? ""] ?? "You", text, "attachment") });
	};
	// Since the last turn: whether a user message was shown, and the last round divider.
	let prompted = false;
	let divider: HTMLElement | undefined;
	for (const child of log.children) {
		if (!(child instanceof HTMLElement)) continue;
		if (child.classList.contains(tr.userWrap)) {
			user(child);
			if (!isQueued(child) && shown(child)) prompted = true;
		} else if (child.classList.contains(tr.wakeupNote)) {
			// A scheduled wakeup or another session's message prompts the turn after it, not the loop.
			if (shown(child)) prompted = true;
		} else if (child.classList.contains(tr.phase) && child.classList.contains(tr.end)) {
			// "Loop finished": a turn after it belongs to no round.
			prompted = false;
			divider = undefined;
		} else if (child.classList.contains(tr.phase) && shown(child)) divider = child;
		else if (child.classList.contains(tr.turn)) {
			if (divider && !prompted && shown(child)) out.push({ kind: "round", target: divider, label: (divider.textContent ?? "").replace(/\s+/g, " ").trim() });
			prompted = false;
			divider = undefined;
			// Awaiting a reply: at the turn's start and after each message sent into it.
			let awaiting = true;
			for (const n of child.children) {
				if (!(n instanceof HTMLElement)) continue;
				if (n.classList.contains(tr.userWrap)) {
					user(n);
					awaiting = true;
				} else if (awaiting && n.classList.contains(tr.prose) && shown(n)) {
					out.push({ kind: "agent", target: n, label: labelOf(agent, n) });
					awaiting = false;
				}
			}
		}
	}
	return out;
}

export type StackSizes = { bar: number; gap: number; minBar: number; minGap: number };

/** Bar height and gap for `n` stacked bars in `height` px: shrink the gap first (to `minGap`), then the bars (to `minBar`). */
export function fitStack(n: number, height: number, { bar, gap, minBar, minGap }: StackSizes): { bar: number; gap: number } {
	if (n <= 1) return { bar, gap };
	if (n * bar + (n - 1) * gap <= height) return { bar, gap };
	const g = Math.max(minGap, Math.min(gap, Math.floor((height - n * bar) / (n - 1))));
	if (n * bar + (n - 1) * g <= height) return { bar, gap: g };
	return { bar: Math.max(minBar, Math.min(bar, Math.floor((height - (n - 1) * g) / n))), gap: g };
}

// Extra height of the magnified bars around the pointer (+2 hovered, +1 on each neighbour); keep in step with messageRail.module.css.
const OPEN_CHROME = 4;
// How many bars on each side of the hovered one are magnified.
const NEAR = 3;
// Pointer hit area around the group is a ::before in the CSS (inset -8px); the group takes all rail pointer events.

/**
 * Add a rail after `log` with one jump bar per message in it, kept in step as the log grows, resizes and scrolls.
 * `agentName` names the pane's agent in the bars' labels; `onJump` runs before a bar scrolls the log.
 */
export function initMessageRail(log: HTMLElement, opts: { agentName?: () => string; onJump?: () => void } = {}): HTMLElement {
	const { agentName, onJump } = opts;
	const rail = document.createElement("div");
	rail.className = css.rail ?? "";
	rail.dataset.q = "rail";
	rail.hidden = true;
	rail.setAttribute("role", "navigation");
	rail.setAttribute("aria-label", "Jump to message");
	log.after(rail);
	const bars: HTMLButtonElement[] = [];
	const group = document.createElement("div");
	group.className = css.group ?? "";
	rail.append(group);
	let markers: Marker[] = [];
	let frame = 0;
	let full = false;

	const targetTop = (m: Marker) => m.target.getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop;

	const highlight = () => {
		const top = log.scrollTop;
		const bottom = top + log.clientHeight;
		markers.forEach((m, i) => {
			const t = targetTop(m);
			bars[i]?.classList.toggle(css.inView, t + m.target.offsetHeight > top && t < bottom);
		});
	};

	const layout = () => {
		// A subagent's transcript shown in place of the main one (data-view) has no messages to jump between.
		markers = log.dataset.view ? [] : findMarkers(log, agentName?.());
		rail.hidden = markers.length < 2;
		if (rail.hidden) {
			// Hiding it fires no pointerleave: drop the hover, or it shows stuck open when it comes back.
			close();
			return;
		}
		while (bars.length < markers.length) {
			const bar = document.createElement("button");
			bar.type = "button";
			const i = bars.length;
			bar.addEventListener("click", () => {
				const m = markers[i];
				if (!m) return;
				onJump?.();
				const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
				log.scrollTo({ top: Math.max(0, targetTop(m) - 8), behavior: reduce ? "auto" : "smooth" });
			});
			bars.push(bar);
			group.append(bar);
		}
		while (bars.length > markers.length) bars.pop()?.remove();
		if (hovered && !bars.includes(hovered)) hover(undefined);
		const n = markers.length;
		const room = rail.clientHeight;
		const closed = fitStack(n, room, { bar: 2, gap: 3, minBar: 1, minGap: 1 });
		// Open shrinks as far as closed does, so a stack that fits closed never spills out of the pane when opened.
		const open = fitStack(n, room - OPEN_CHROME, { bar: 4, gap: 6, minBar: 1, minGap: 1 });
		group.style.setProperty("--bar-h", `${closed.bar}px`);
		group.style.setProperty("--gap", `${closed.gap}px`);
		group.style.setProperty("--open-bar-h", `${open.bar}px`);
		group.style.setProperty("--open-gap", `${open.gap}px`);
		markers.forEach((m, i) => {
			const bar = bars[i];
			if (!bar) return;
			bar.className = `${css.bar} ${m.kind === "agent" ? css.agent : m.kind === "round" ? css.round : ""}`;
			if (bar === hovered) bar.classList.add(css.hover);
			bar.title = bar.ariaLabel = m.label;
		});
		// The tooltip comes from the group (bars take no pointer events): keep it in step with a reply still streaming.
		if (hovered) group.title = hovered.title;
		highlight();
	};

	const schedule = (isFull: boolean) => {
		full ||= isFull;
		if (frame) return;
		frame = requestAnimationFrame(() => {
			frame = 0;
			const f = full;
			full = false;
			if (f) layout();
			else highlight();
		});
	};

	// Bars sit a few pixels apart, so the pointer picks the bar whose centre is nearest, never a hit area.
	let hovered: HTMLButtonElement | undefined;
	const hover = (bar: HTMLButtonElement | undefined) => {
		if (bar === hovered) return;
		hovered?.classList.remove(css.hover);
		hovered = bar;
		bar?.classList.add(css.hover);
		const at = bar ? bars.indexOf(bar) : -1;
		bars.forEach((b, i) => {
			const d = Math.abs(i - at);
			if (at >= 0 && d >= 1 && d <= NEAR) b.dataset.near = String(d);
			else delete b.dataset.near;
		});
		group.title = bar?.title ?? "";
		group.style.cursor = bar ? "pointer" : "";
	};
	function close() {
		group.classList.remove(css.open);
		hover(undefined);
	}
	const pick = (y: number) => {
		group.classList.add(css.open);
		let best: HTMLButtonElement | undefined;
		let dist = Infinity;
		for (const bar of bars) {
			const r = bar.getBoundingClientRect();
			const d = Math.abs(r.top + r.height / 2 - y);
			if (d < dist) [best, dist] = [bar, d];
		}
		hover(best);
	};
	group.addEventListener("pointermove", (ev) => pick(ev.clientY));
	group.addEventListener("pointerleave", close);
	// The group sits over the log, so wheel and trackpad scrolling over it would otherwise go nowhere.
	group.addEventListener(
		"wheel",
		(ev) => {
			ev.preventDefault();
			const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? log.clientHeight : 1;
			log.scrollBy({ top: ev.deltaY * unit, left: 0 });
		},
		{ passive: false },
	);
	group.addEventListener("click", (ev) => {
		if ((ev.target as Element).closest("button")) return;
		pick(ev.clientY);
		hovered?.click();
	});

	new MutationObserver(() => schedule(true)).observe(log, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "data-queued", "data-view", "class", "style"] });
	new ResizeObserver(() => schedule(true)).observe(log);
	log.addEventListener("scroll", () => schedule(false), { passive: true });
	schedule(true);
	return rail;
}
