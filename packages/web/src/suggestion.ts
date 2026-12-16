// The "Chat in a new session" card shown where the agent suggests continuing in a fresh session.

import { loopEnabled } from "@get-ouroboros/ouroboros-client";
import { el, icon, ui } from "./dom.ts";
import { newSession, newSessionHere } from "./sidebar.ts";
import s from "./suggestion.module.css";

/** How long the button stays disabled after a request went out, against a double click. */
const GUARD_MS = 3000;

/** The card. Its dismiss button removes it, after calling `onDismiss` (to remember the dismissal, say). Once a session
 *  started from it exists, it calls `onAccept` and is marked "Started"; `accepted` shows that mark from the outset (a
 *  replay). The buttons stay usable, to start it again. */
export function suggestionCard(sug: { prompt: string; title?: string; cwd?: string }, opts: { onDismiss?: () => void; onAccept?: () => void; accepted?: boolean } = {}): HTMLElement {
	const card = el("div", s.suggest);
	const body = el("div", s.suggestBody, sug.prompt);
	const more = el("button", s.suggestMore);
	more.type = "button";
	more.hidden = true;
	const sync = () => {
		const open = body.classList.contains(s.open);
		const clamped = !open && body.scrollHeight > body.clientHeight + 1;
		body.classList.toggle(s.clamped, clamped);
		body.title = clamped ? "Click to expand" : open ? "Click to collapse" : "";
		more.hidden = !clamped && !open;
		more.textContent = open ? "Show less" : "Show more";
		more.setAttribute("aria-expanded", String(open));
	};
	// Whether the text is cut off is known only once it has a size; it changes with the width.
	new ResizeObserver(sync).observe(body);
	const toggle = () => {
		if (!body.classList.contains(s.clamped) && !body.classList.contains(s.open)) return;
		body.classList.toggle(s.open);
		sync();
	};
	body.addEventListener("click", () => {
		// Selecting text to copy it is not a click to expand or collapse.
		if (getSelection()?.toString()) return;
		toggle();
	});
	more.addEventListener("click", toggle);
	const go = el("button", `${ui.primary} ${s.suggestGo}`, "Chat in a new session");
	go.type = "button";
	go.title = "Start a new session and send this prompt";
	// "Create": a new session with the prompt in its composer, unsent, to edit first.
	const create = el("button", s.suggestGo, "Create");
	create.type = "button";
	create.title = "Start a new session with this prompt in its composer, to edit before sending";
	const buttons = [go, create];
	// Marked started only once the server has made the session: a rejected request leaves the card as it was.
	const onCreated = () => {
		markAccepted();
		opts.onAccept?.();
	};
	const start = (draft: boolean) => {
		// The prompt goes as a loop task when this session's Loop switch is on, as the composer's "/new <prompt>" sends it.
		const how = draft ? { draft: sug.prompt, onCreated } : { prompt: sug.prompt, loop: loopEnabled(), onCreated };
		// The folder the agent picked, else the one on show's.
		const sent = sug.cwd ? newSession(sug.cwd, how) : newSessionHere(how);
		if (!sent) return;
		for (const b of buttons) b.disabled = true;
		setTimeout(() => buttons.forEach((b) => (b.disabled = false)), GUARD_MS);
	};
	go.addEventListener("click", () => start(false));
	create.addEventListener("click", () => start(true));
	const row = el("div", s.suggestActions);
	row.append(go, create);
	const head = el("div", s.suggestHead);
	const label = el("div", s.suggestLabel, sug.title || "Suggested new session");
	// Where the agent picked for it to run, when it picked a folder.
	const where = sug.cwd?.split("/").filter(Boolean).at(-1);
	if (where) {
		label.append(el("span", s.suggestFolder, ` · in ${where}`));
		label.title = `Runs in ${sug.cwd}`;
	}
	// Shown once a session was started from the card; the buttons then start another.
	const started = el("span", s.suggestStarted);
	started.append(icon("check"), el("span", null, "Started"));
	started.title = "A session was started from this suggestion";
	started.hidden = true;
	const markAccepted = () => {
		started.hidden = false;
		go.textContent = "Chat in a new session again";
		go.title = "Start another new session and send this prompt";
		create.textContent = "Create again";
	};
	if (opts.accepted) markAccepted();
	label.append(started);
	head.append(label);
	const x = el("button", `${ui.ghost} ${ui.round} ${s.suggestDismiss}`);
	x.type = "button";
	x.title = "Dismiss";
	x.setAttribute("aria-label", "Dismiss suggestion");
	x.append(icon("cross"));
	x.addEventListener("click", () => {
		opts.onDismiss?.();
		card.remove();
	});
	head.append(x);
	card.append(head, body, more, row);
	return card;
}
