// Header badge while remote control (/rc or `ouroboros rc`) serves the page to the tailnet, with a hover/focus/tap
// popover of the Phone URL as a QR code and a link. When the proxy dies on its own the badge stays, marked stopped, and
// its popover offers a Restart button.

import { renderSVG } from "uqr";
import { request } from "@get-ouroboros/ouroboros-client";
import type { ServerMessage } from "@get-ouroboros/ouroboros-protocol";
import { $, el, icon } from "./dom.ts";
import { remoteControlAvailable } from "./remoteCommand.ts";
import s from "./remote.module.css";

let badge: HTMLElement | undefined;

/** Asks the server to start the proxy again; the badge turns live through its `remote` broadcast, a failure shows in the popover. */
async function restart(btn: HTMLButtonElement, err: HTMLElement) {
	// Disabling the focused button blurs it, which would drop :focus-within and hide the popover mid-restart.
	badge?.classList.add(s.open!);
	btn.disabled = true;
	btn.textContent = "Restarting…";
	err.textContent = "";
	try {
		const r = await request<Extract<ServerMessage, { type: "remoteEnabled" }>>({ type: "enableRemote" }, { timeoutMs: 60_000 });
		if (r.url) return;
		err.textContent = r.error ?? "Restart failed.";
	} catch (e) {
		err.textContent = e instanceof Error ? e.message : String(e);
	}
	btn.disabled = false;
	btn.textContent = "Restart";
}

/** The popover's contents while live: the Phone URL as a QR code and a link. */
function livePop(url: string): Node[] {
	const qr = el("img", s.qr);
	qr.src = `data:image/svg+xml,${encodeURIComponent(renderSVG(url, { border: 2 }))}`;
	qr.alt = "QR code of the Phone URL";
	const link = el("a", s.url, url);
	link.href = url;
	link.target = "_blank";
	link.rel = "noopener";
	return [el("div", s.popHead, "Remote control on"), qr, link, el("div", s.popNote, "Scan the code, or open the URL on a device in your tailnet. /rc off turns it off.")];
}

/** The popover's contents once the proxy died on its own: what happened, and a Restart button where /rc is offered. */
function stoppedPop(): Node[] {
	const note = el("div", s.popNote);
	note.append(el("code", null, "tailscale serve"), " exited unexpectedly; the Phone URL no longer works.");
	const nodes: Node[] = [el("div", s.popHead, "Remote control stopped"), note];
	const err = el("div", s.popError);
	err.setAttribute("role", "alert");
	if (remoteControlAvailable()) {
		const btn = el("button", s.restart, "Restart");
		btn.type = "button";
		btn.addEventListener("click", () => void restart(btn, err));
		nodes.push(btn);
	}
	nodes.push(err);
	return nodes;
}

/** Shows the badge for a `remote` message: live with its url, stopped, or hidden when remote control is off (or undefined). */
export function renderRemote(m: Extract<ServerMessage, { type: "remote" }> | undefined) {
	const url = m?.url;
	if (!url && !m?.stopped) {
		if (badge) {
			badge.hidden = true;
			badge.classList.remove(s.open!);
		}
		return;
	}
	if (!badge) {
		badge = el("span", s.remote);
		badge.tabIndex = 0;
		badge.setAttribute("aria-describedby", "remote-pop");
		// Touch has no hover: a tap toggles the popover, a tap elsewhere closes it.
		badge.addEventListener("click", (e) => {
			if (!(e.target instanceof HTMLAnchorElement || e.target instanceof HTMLButtonElement)) badge!.classList.toggle(s.open!);
		});
		document.addEventListener("pointerdown", (e) => {
			if (badge && !badge.contains(e.target as Node)) badge.classList.remove(s.open!);
		});
		$("cwd").after(badge);
	}
	const pop = el("div", s.pop);
	pop.id = "remote-pop";
	pop.setAttribute("role", "tooltip");
	pop.append(...(url ? livePop(url) : stoppedPop()));
	badge.classList.toggle(s.stopped!, !url);
	badge.replaceChildren(icon({ d: "M5 2.5h6v11H5zM7.5 11.5h1" }), el("span", null, url ? "Remote" : "Remote stopped"), pop);
	badge.hidden = false;
}
