// Pane banners: an element an embedding app keeps as the first child of a role's pane log (see setPaneBanner in
// extend.ts). The log is rebuilt on every session switch and replay, so panes.ts calls paneLogChanged from the log's
// MutationObserver and the banner is put back after each rebuild. Whether the banner is alone is read from the DOM.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { firstQueued } from "./logFoot.ts";

/** A role's banner, and whether its log held only the banner at the last change (the next content then pins the
 *  pane to the bottom once). A role has one banner element and an element is the banner of one role. */
interface Banner {
	el: HTMLElement;
	alone: boolean;
}
const banners = new Map<Role, Banner>();
/** Pane foots: an element an embedding app keeps at the end of a role's pane log, above its queued steers (see setPaneFoot). */
const foots = new Map<Role, HTMLElement>();
/** The part of a pane this module drives: its log and whether it follows the bottom. */
interface BannerPane {
	log: HTMLElement;
	stick: boolean;
}
const panes = new Map<Role, BannerPane>();

/** Whether the element is the role's banner. */
export const isPaneBanner = (role: Role, node: Element): boolean => banners.get(role)?.el === node;

/** Whether the role's log holds nothing but its banner (so a tall banner must not be scrolled away). */
export function bannerAlone(role: Role): boolean {
	const banner = banners.get(role)?.el;
	const log = panes.get(role)?.log;
	if (!banner || !log || log.firstElementChild !== banner) return false;
	// Empty boxes (a hidden user message leaves a display:none turn box) don't count as content.
	for (let i = 1; i < log.children.length; i++) {
		const c = log.children[i]!;
		if (c.children.length || c.textContent) return false;
	}
	return true;
}

/**
 * The log changed (panes.ts calls this from its observer): put the banner back first if it is gone (a rebuild). When
 * the banner becomes alone (or is put back alone) show it from the top, and while it is alone make the pane follow
 * what comes next (a rewind that emptied the log must not leave the re-sent message and its reply unfollowed). Once
 * content arrives, pin to the bottom if the pane follows it (only on that change: other writes are left alone).
 */
export function paneLogChanged(role: Role) {
	const banner = banners.get(role);
	const pane = panes.get(role);
	if (!pane) return;
	const { log } = pane;
	placeFoot(role, log);
	const reinserted = !!banner && log.firstElementChild !== banner.el;
	if (reinserted) log.prepend(banner.el);
	if (!banner) return;
	if (bannerAlone(role)) {
		// Not on every change while alone: a user scrolled down inside a tall banner stays where they are.
		if (reinserted || !banner.alone) log.scrollTop = 0;
		pane.stick = true;
		banner.alone = true;
	} else if (banner.alone) {
		banner.alone = false;
		if (pane.stick) log.scrollTop = log.scrollHeight;
	}
}

/** Empties a pane's log for a rebuild but keeps its banner in place, so focus and state inside the banner survive. */
export function clearLog(role: Role, log: HTMLElement) {
	const b = banners.get(role);
	// Content may have streamed into a box since the last child change; with a fresh flag the observer shows a banner
	// left alone by this clear from the top, and leaves one that already was alone (a reconnect) where the user is.
	if (b) b.alone = bannerAlone(role);
	const banner = b?.el;
	const foot = foots.get(role);
	// A copy: removing from the live collection while walking it would skip children.
	for (const c of Array.from(log.children)) if (c !== banner && c !== foot) c.remove();
}

/** panes.ts: a pane exists; apply any banner set before it was created. */
export function registerPaneLog(role: Role, pane: BannerPane) {
	panes.set(role, pane);
	paneLogChanged(role);
}

/** Set or (undefined) remove the role's banner. An element moved to another role leaves the first one. */
export function setPaneBanner(role: Role, banner: HTMLElement | undefined) {
	const old = banners.get(role)?.el;
	if (old === banner) return;
	old?.remove();
	if (banner) {
		for (const [r, b] of banners) if (b.el === banner) banners.delete(r);
		// Out of the old role's log even when this role's pane does not exist yet.
		banner.remove();
		banners.set(role, { el: banner, alone: false });
	} else banners.delete(role);
	paneLogChanged(role);
}

/** Puts the role's foot back at the end of its log, above the queued steers (a no-op when it already is). */
function placeFoot(role: Role, log: HTMLElement) {
	const foot = foots.get(role);
	if (!foot) return;
	const at = firstQueued(log);
	if (at ? foot.nextElementSibling === at && foot.parentElement === log : foot.parentElement === log && log.lastElementChild === foot) return;
	if (at) at.before(foot);
	else log.append(foot);
}

/** Set or (undefined) remove the role's foot. An element moved to another role leaves the first one. */
export function setPaneFoot(role: Role, foot: HTMLElement | undefined) {
	const old = foots.get(role);
	if (old === foot) return;
	old?.remove();
	if (foot) {
		for (const [r, f] of foots) if (f === foot) foots.delete(r);
		foot.remove();
		foot.dataset.foot = "";
		foots.set(role, foot);
	} else foots.delete(role);
	if (old) delete old.dataset.foot;
	const log = panes.get(role)?.log;
	if (log) paneLogChanged(role);
}
