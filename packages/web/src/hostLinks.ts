// The embedding host's own links, shown at the sidebar's foot (the server's "links" message). Built with DOM
// properties only; an entry without a label or whose href is not a same-origin path (isLocalPath) is skipped.

import { type HostLink, isLocalPath } from "@get-ouroboros/ouroboros-protocol";
import { el } from "./dom.ts";
import s from "./sidebar.module.css";

/** One link: an anchor for a GET link, a form with a submit button for a POST one. */
function linkItem(link: HostLink): HTMLLIElement {
	const item = el("li", s.hostLink);
	if (link.method === "post") {
		const form = el("form");
		form.method = "post";
		form.action = link.href;
		const button = el("button", s.hostLinkButton, link.label);
		button.type = "submit";
		form.append(button);
		item.append(form);
	} else {
		const a = el("a", s.hostLinkAnchor, link.label);
		a.href = link.href;
		item.append(a);
	}
	return item;
}

/** The links row (hidden while it has none) and `set`, which replaces its links. */
export function createHostLinks(): { el: HTMLElement; set: (links: readonly HostLink[]) => void } {
	const row = el("nav", s.hostLinks);
	row.setAttribute("aria-label", "Links");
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
