import type { SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import type { IconName, IconPath } from "./dom.ts";

/** A button in a host group's heading (see setSessionGrouping in extend.ts). */
export interface SessionGroupAction {
	/** Stable id; the button gets data-action=<id>. */
	id: string;
	/** Accessible name and tooltip (unless there is a hint). */
	label: string;
	/** Default "plus". Like ActionButtonOptions.icon: a built-in name, a {d} path, or an SVGElement. Shown icon-only. */
	icon?: IconName | IconPath | SVGElement;
	/** Shown but not runnable (aria-disabled, stays focusable so the hint is reachable; clicks are ignored). */
	disabled?: boolean;
	/** Why or what: the tooltip; while disabled it is also shown as a line under the group's heading and linked with aria-describedby. */
	hint?: string;
	onClick: (group: HostSessionGroup) => void;
}

/** A group of sessions the host puts in the sidebar (see setSessionGrouping in extend.ts). */
export interface HostSessionGroup {
	/** Unique, stable key (duplicates after the first are dropped). */
	key: string;
	/** Heading text ("" shows none, as with setSessionGroupLabel). */
	label: string;
	/** Heading tooltip. */
	title?: string;
	/** The group's sessions in display order (pick them from the list the function gets). */
	sessions: readonly SessionSummary[];
	actions?: readonly SessionGroupAction[];
	/** Text shown under the heading when the group has no sessions, e.g. "No open chats". */
	empty?: string;
}

export type SessionGrouping = (sessions: readonly SessionSummary[]) => readonly HostSessionGroup[];

let grouping: SessionGrouping | undefined;
let onChange: (() => void) | undefined;

/** Set (or with undefined clear) how the sidebar groups sessions; see setSessionGrouping in extend.ts. */
export function setSessionGrouping(fn: SessionGrouping | undefined) {
	grouping = fn;
	onChange?.();
}

/** Render the sidebar again with the last session list, for when the host's own state changed; see refreshSessionGrouping in extend.ts. */
export function refreshSessionGrouping() {
	onChange?.();
}

/** For the sidebar: `onChange` (replacing any earlier one) re-renders it. */
export function bindSessionGrouping(change: () => void) {
	onChange = change;
}

const isAction = (a: unknown): a is SessionGroupAction => !!a && typeof (a as SessionGroupAction).id === "string" && typeof (a as SessionGroupAction).label === "string" && typeof (a as SessionGroupAction).onClick === "function";

/**
 * The host's groups for `sessions`, normalized (keys unique, sessions from the list and each in one group, valid
 * actions only), with sessions it placed nowhere in a last group keyed "" headed `fallbackLabel`; undefined when no
 * grouping is set or it failed (the sidebar then groups as usual).
 */
export function hostGroups(sessions: readonly SessionSummary[], fallbackLabel: string): HostSessionGroup[] | undefined {
	if (!grouping) return undefined;
	let raw: readonly HostSessionGroup[];
	try {
		raw = grouping(sessions);
	} catch (err) {
		console.error("session grouping failed", err);
		return undefined;
	}
	if (!Array.isArray(raw)) {
		console.error("session grouping failed", new TypeError("expected an array of groups"));
		return undefined;
	}
	const byId = new Map(sessions.map((x) => [x.id, x]));
	const placed = new Set<string>();
	const keys = new Set<string>();
	const out: HostSessionGroup[] = [];
	for (const g of raw as (HostSessionGroup | undefined)[]) {
		if (!g || typeof g.key !== "string" || g.key === "" || keys.has(g.key)) continue;
		keys.add(g.key);
		const own: SessionSummary[] = [];
		for (const x of Array.isArray(g.sessions) ? g.sessions : []) {
			const known = byId.get(x?.id);
			if (!known || placed.has(known.id)) continue;
			placed.add(known.id);
			own.push(known);
		}
		out.push({ ...g, label: typeof g.label === "string" ? g.label : "", sessions: own, actions: Array.isArray(g.actions) ? g.actions.filter(isAction) : [] });
	}
	const rest = sessions.filter((x) => !placed.has(x.id));
	if (rest.length) out.push({ key: "", label: fallbackLabel, sessions: rest, actions: [] });
	return out;
}
