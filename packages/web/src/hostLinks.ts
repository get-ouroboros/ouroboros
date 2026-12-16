// The embedding host's own links, shown at the sidebar's foot or top (the server's "links" message). Built with DOM
// properties only; an entry without a label or whose href is not a same-origin path (isLocalPath) is skipped.

import { type HostLink, isLocalPath } from "@get-ouroboros/ouroboros-protocol";
import { el } from "./dom.ts";
import s from "./sidebar.module.css";

/** One link: an anchor for a GET link, a form with a submit button for a POST one; `appearance: "button"` draws it as a
 *  bordered button (like "Open folder…"). */
function linkItem(link: HostLink): HTMLLIElement {
	const item = el("li", s.hostLink);
	if (link.appearance === "button") item.classList.add(s.hostLinkAsButton!);
	if (link.method === "post") {
		const form = el("form");
		form.method = "post";
		form.action = link.href;
		const button = el("button", s.hostLinkControl, link.label);
		button.type = "submit";
		form.append(button);
		item.append(form);
	} else {
		const a = el("a", s.hostLinkControl, link.label);
		a.href = link.href;
		item.append(a);
	}
	return item;
}

/** The links row (hidden while it has none) and `set`, which replaces its links. `placement` "top" is the menu-item
 *  row at the sidebar's top; "foot" (the default) the small row at its foot. */
export function createHostLinks(placement: "top" | "foot" = "foot"): { el: HTMLElement; set: (links: readonly HostLink[]) => void } {
	const top = placement === "top";
	const row = el("nav", top ? s.hostLinksTop : s.hostLinks);
	row.setAttribute("aria-label", top ? "Menu links" : "Links");
	row.hidden = true;
	return {
		el: row,
		set(links) {
			const items = links.filter((l) => typeof l.label === "string" && l.label.trim() && isLocalPath(l.href)).map(linkItem);
			const list = el("ul", s.hostLinkList);
			list.append(...items);
			row.replaceChildren(list);
			row.hidden = items.length === 0;
		},
	};
}
