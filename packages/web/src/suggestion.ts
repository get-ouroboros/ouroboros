// The "Chat in a new session" card shown where the agent suggests continuing in a fresh session.

import { el, ui } from "./dom.ts";
import { newSessionHere } from "./sidebar.ts";
import s from "./suggestion.module.css";

/** How long the button stays disabled after a request went out, against a double click. */
const GUARD_MS = 3000;

export function suggestionCard(sug: { prompt: string; title?: string }): HTMLElement {
	const card = el("div", s.suggest);
	const body = el("div", s.suggestBody, sug.prompt);
	const sync = () => {
		const open = body.classList.contains(s.open);
		const clamped = !open && body.scrollHeight > body.clientHeight + 1;
		body.classList.toggle(s.clamped, clamped);
		body.title = clamped ? "Click to expand" : open ? "Click to collapse" : "";
	};
	// Whether the text is cut off is known only once it has a size; it changes with the width.
	new ResizeObserver(sync).observe(body);
	body.addEventListener("click", () => {
		if (!body.classList.contains(s.clamped) && !body.classList.contains(s.open)) return;
		body.classList.toggle(s.open);
		sync();
	});
	const go = el("button", `${ui.primary} ${s.suggestGo}`, "Chat in a new session");
	go.type = "button";
	go.addEventListener("click", () => {
		if (!newSessionHere(sug.prompt)) return;
		go.disabled = true;
		setTimeout(() => (go.disabled = false), GUARD_MS);
	});
	card.append(el("div", s.suggestLabel, sug.title || "Suggested new session"), body, go);
	return card;
}
