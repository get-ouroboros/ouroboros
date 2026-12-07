// Header badge while remote control (/rc or `ouroboros rc`) serves the page to the tailnet, with a hover/focus/tap
// popover of the Phone URL as a QR code and a link.

import { renderSVG } from "uqr";
import { $, el, icon } from "./dom.ts";
import s from "./remote.module.css";

let badge: HTMLElement | undefined;

/** Shows the badge for url, or hides it when remote control is off (url undefined). */
export function renderRemote(url: string | undefined) {
	if (!url) {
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
			if (!(e.target instanceof HTMLAnchorElement)) badge!.classList.toggle(s.open!);
		});
		document.addEventListener("pointerdown", (e) => {
			if (badge && !badge.contains(e.target as Node)) badge.classList.remove(s.open!);
		});
		$("cwd").after(badge);
	}
	const qr = el("img", s.qr);
	qr.src = `data:image/svg+xml,${encodeURIComponent(renderSVG(url, { border: 2 }))}`;
	qr.alt = "QR code of the Phone URL";
	const link = el("a", s.url, url);
	link.href = url;
	link.target = "_blank";
	link.rel = "noopener";
	const pop = el("div", s.pop);
	pop.id = "remote-pop";
	pop.setAttribute("role", "tooltip");
	pop.append(el("div", s.popHead, "Remote control on"), qr, link, el("div", s.popNote, "Scan the code, or open the URL on a device in your tailnet. /rc off turns it off."));
	badge.replaceChildren(icon({ d: "M5 2.5h6v11H5zM7.5 11.5h1" }), el("span", null, "Remote"), pop);
	badge.hidden = false;
}
