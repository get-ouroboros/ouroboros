// Pane cutoffs: hide a role's transcript before one tool call (see setPaneCutoff in extend.ts). The log is rebuilt on
// every replay, rewind and session switch, so the cutoff is a rule applied again after each change (panes.ts calls
// paneCutoffChanged from the log's observer, transcript.ts when a tool row or a renderer's element is placed), not state
// stored in the DOM.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { isFoot, isQueued } from "./logFoot.ts";
import { isPaneBanner } from "./paneBanner.ts";

/** What an embedding app asked for: hide everything before the call `before` (or, with `all`, everything), show `placeholder()` in its place. */
export type PaneCutoff =
	| {
			/** The tool call's id. Everything before the entry that holds it is hidden; nothing is hidden while the id is not in the log. */
			before: string;
			/** Builds the element shown where the hidden entries were (called once per cutoff, the element is reused after rebuilds). */
			placeholder: () => HTMLElement;
	  }
	| {
			/** Hide every entry of the log (also those that arrive later), except the banner, the foot and queued steers. */
			all: true;
			/** Builds the element shown at the top of the conversation, even when the log has no entries (once per cutoff). */
			placeholder: () => HTMLElement;
	  };

/** The part of a pane this module drives: its log and where a tool call's element is (its row, or a renderer's element). */
export interface CutoffPane {
	log: HTMLElement;
	anchor: (callId: string) => Element | undefined;
}

interface State {
	cut?: PaneCutoff;
	pane?: CutoffPane;
	/** The element shown in place of the hidden entries (built once per cutoff). */
	ph?: HTMLElement;
	/** Elements this module hid (an element that was hidden already is left alone). */
	hidden: Set<HTMLElement>;
}
const states = new Map<Role, State>();
const stateOf = (role: Role): State => {
	let s = states.get(role);
	if (!s) states.set(role, (s = { hidden: new Set() }));
	return s;
};

function hide(node: HTMLElement) {
	node.hidden = true;
	// Out of reach too: no focus, no find-in-page, no selection, not read by assistive technology.
	node.inert = true;
	node.dataset.cutoff = "";
	node.style.setProperty("display", "none", "important");
}

function show(node: HTMLElement) {
	node.hidden = false;
	node.inert = false;
	delete node.dataset.cutoff;
	node.style.removeProperty("display");
}

/** Every element before the anchor, at each level from the anchor up to the log (what comes earlier in the same turn too). */
function before(role: Role, s: State, log: HTMLElement, anchor: Element): HTMLElement[] {
	const out: HTMLElement[] = [];
	for (let n: Element | null = anchor; n && n !== log; n = n.parentElement) {
		for (let sib = n.previousElementSibling; sib; sib = sib.previousElementSibling) {
			// A <details>' summary is its header (a tool group's), not an earlier entry.
			if (sib === s.ph || sib.tagName === "SUMMARY" || (n.parentElement === log && isPaneBanner(role, sib))) continue;
			out.push(sib as HTMLElement);
		}
	}
	return out;
}

/** Brings the DOM in line with the role's cutoff. Idempotent: panes.ts calls it from the log's observer. */
export function paneCutoffChanged(role: Role) {
	const s = states.get(role);
	if (!s) return;
	const { cut, pane } = s;
	let target: HTMLElement[] = [];
	/** The log's child that holds the anchor (the anchor itself when it is one). */
	let top: Element | undefined;
	if (cut && pane && "all" in cut) {
		for (const n of Array.from(pane.log.children))
			if (n !== s.ph && !isPaneBanner(role, n) && !isFoot(n) && !isQueued(n)) target.push(n as HTMLElement);
	} else if (cut && pane && "before" in cut) {
		const a = pane.anchor(cut.before);
		if (a && pane.log !== a && pane.log.contains(a)) {
			target = before(role, s, pane.log, a);
			for (top = a; top.parentElement !== pane.log; top = top.parentElement!);
		}
	}
	const want = new Set(target);
	for (const n of s.hidden)
		if (!want.has(n)) {
			s.hidden.delete(n);
			show(n);
		}
	for (const n of target)
		if (!s.hidden.has(n) && !n.hidden) {
			s.hidden.add(n);
			hide(n);
		}
	// The placeholder stands before the first hidden entry of the log itself (a replay rebuilds and reorders them).
	// When only entries inside the anchor's own turn are hidden, it stands before that turn.
	const everything = !!cut && "all" in cut;
	const first = pane && everything
		? (Array.from(pane.log.children).find((n) => n !== s.ph && !isPaneBanner(role, n)) as HTMLElement | undefined) ?? null
		: pane && want.size ? ((Array.from(pane.log.children).find((n) => want.has(n as HTMLElement)) ?? top) as HTMLElement | undefined) : undefined;
	if (cut && pane && (first || (everything && first === null))) {
		if (!s.ph) {
			try {
				s.ph = cut.placeholder();
			} catch (err) {
				console.error("Pane cutoff placeholder failed:", err);
				return;
			}
		}
		if (first) {
			if (s.ph.nextElementSibling !== first || s.ph.parentElement !== pane.log) first.before(s.ph);
		} else if (s.ph.parentElement !== pane.log || s.ph.nextElementSibling) pane.log.append(s.ph);
	} else s.ph?.remove();
}

/** panes.ts: a pane exists; apply any cutoff set before it was created. */
export function registerCutoffPane(role: Role, pane: CutoffPane) {
	stateOf(role).pane = pane;
	paneCutoffChanged(role);
}

/** Set or (undefined) clear the role's cutoff; see setPaneCutoff in extend.ts. */
export function setPaneCutoff(role: Role, cut: PaneCutoff | undefined) {
	const s = stateOf(role);
	if (s.cut !== cut) {
		s.ph?.remove();
		s.ph = undefined;
	}
	s.cut = cut;
	paneCutoffChanged(role);
}
