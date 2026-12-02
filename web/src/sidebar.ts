// Left sidebar: the sessions this server runs (all in one working directory). Click one to switch to it.

import type { SessionSummary } from "../../src/types.ts";
import { send, sessionId, switchSession } from "./connection.ts";
import { $, el, icon, ui } from "./dom.ts";
import s from "./sidebar.module.css";

let list: HTMLUListElement;

export function initSidebar() {
	const nav = $("sessions");
	nav.className = s.sidebar;
	const newButton = el("button", s.new, "New session");
	newButton.type = "button";
	newButton.title = "Start another session in the same working directory";
	newButton.addEventListener("click", () => send({ type: "newSession" }));
	list = el("ul", s.list);
	nav.append(newButton, list);

	// Narrow screens: the sidebar is hidden behind a header toggle.
	const toggle = el("button", `${ui.ghost} ${s.toggle}`, "Sessions");
	toggle.type = "button";
	toggle.setAttribute("aria-controls", "sessions");
	toggle.setAttribute("aria-expanded", "false");
	toggle.addEventListener("click", () => {
		const open = nav.classList.toggle(s.open!);
		toggle.setAttribute("aria-expanded", String(open));
	});
	$("top").prepend(toggle);
	nav.addEventListener("click", (e) => {
		if ((e.target as HTMLElement).closest("li")) {
			nav.classList.remove(s.open!);
			toggle.setAttribute("aria-expanded", "false");
		}
	});
}

export function renderSessions(next: SessionSummary[]) {
	// The session on show was closed elsewhere: move to the first one.
	if (sessionId && next.length && !next.some((x) => x.id === sessionId)) return switchSession(next[0]!.id);
	// The session shown: the one in the URL (known to be listed by now), else the server's default (the first).
	const current = sessionId ?? next[0]?.id;
	list.replaceChildren(
		...next.map((x) => {
			const li = el("li", s.item);
			const name = x.title ?? x.lastTask?.trim().split("\n", 1)[0] ?? "New session";
			const pick = el("button", s.pick);
			pick.type = "button";
			pick.title = name;
			if (x.id === current) pick.setAttribute("aria-current", "true");
			const dot = el("span", `${s.dot}${x.busy ? ` ${s.busy}` : ""}`);
			dot.setAttribute("aria-hidden", "true");
			pick.append(dot, el("span", s.name, name));
			if (x.busy) pick.append(el("span", s.srOnly, " (working)"));
			pick.addEventListener("click", () => switchSession(x.id));
			li.append(pick);
			if (x.id !== current && next.length > 1) {
				const close = el("button", `${ui.ghost} ${s.close}`);
				close.type = "button";
				close.title = "Close this session";
				close.setAttribute("aria-label", `Close ${name}`);
				close.append(icon("cross"));
				close.addEventListener("click", () => {
					if (!x.busy || confirm("This session is working. Stop and close it?")) send({ type: "closeSession", id: x.id });
				});
				li.append(close);
			}
			return li;
		}),
	);
}
