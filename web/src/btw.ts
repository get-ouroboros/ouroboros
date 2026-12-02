// Side chat (/btw): a drawer over a pane where the user asks side questions on a throwaway read-only backend.
// Its events are live-only; nothing here touches the pane's transcript, busy state or context meter.

import type { BtwEvent } from "../../src/session.ts";
import type { Role } from "../../src/types.ts";
import s from "./btw.module.css";
import { flash, send } from "./connection.ts";
import { el, icon, ui } from "./dom.ts";
import { renderRich } from "./markdown.ts";
import { panes } from "./panes.ts";
import { spinner } from "./transcript.ts";
import t from "./transcript.module.css";

interface Drawer {
	root: HTMLElement;
	log: HTMLElement;
	working: HTMLElement;
	input: HTMLTextAreaElement;
	/** The answer being streamed into, and its text so far. */
	answer?: { node: HTMLElement; text: string };
	busy: boolean;
}

const drawers: Partial<Record<Role, Drawer>> = {};

function open(role: Role): Drawer {
	const existing = drawers[role];
	if (existing) return existing;
	const root = el("aside", s.drawer);
	root.setAttribute("role", "dialog");
	root.setAttribute("aria-label", "Side question");
	const head = el("div", s.head);
	const close = el("button", `${ui.ghost} ${ui.round}`);
	close.type = "button";
	close.title = "Close (Esc)";
	close.setAttribute("aria-label", "Close side chat");
	close.append(icon("cross"));
	close.addEventListener("click", () => closeBtw(role));
	head.append(el("h3", s.title, "By the way"), el("span", s.note, "Not part of the main conversation; discarded on close"), close);
	const log = el("div", s.log);
	log.setAttribute("role", "log");
	const working = el("div", s.working);
	working.setAttribute("role", "status");
	working.append(spinner(), el("span", null, "Thinking"));
	working.hidden = true;
	const form = el("form", s.form);
	const input = el("textarea");
	input.rows = 1;
	input.placeholder = "Ask a follow-up…";
	input.setAttribute("aria-label", "Follow-up question");
	const submit = el("button", `${ui.round} ${ui.primary}`);
	submit.type = "submit";
	submit.setAttribute("aria-label", "Send");
	submit.append(icon("send"));
	form.append(input, submit);
	form.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const text = input.value.trim();
		if (!text || d.busy) return;
		input.value = "";
		send({ type: "btw", role, text });
	});
	input.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.isComposing) {
			ev.preventDefault();
			form.requestSubmit();
		}
	});
	root.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape" || ev.defaultPrevented) return;
		ev.preventDefault();
		closeBtw(role);
	});
	root.append(head, log, working, form);
	panes[role].log.parentElement!.append(root);
	const d: Drawer = { root, log, working, input, busy: false };
	drawers[role] = d;
	return d;
}

/** Opens the role's side chat and asks `text` there. */
export function askBtw(role: Role, text: string) {
	if (!text) return flash("Type a question after /btw.");
	const d = open(role);
	if (d.busy) return flash("The side chat is still answering.");
	send({ type: "btw", role, text });
	d.input.focus();
}

/** Closes the side chat and asks the server to discard its backend. */
export function closeBtw(role: Role) {
	const d = drawers[role];
	if (!d) return;
	d.root.remove();
	delete drawers[role];
	send({ type: "btwClose", role });
	panes[role].input.focus();
}

function append(d: Drawer, node: HTMLElement) {
	const stick = d.log.scrollHeight - d.log.scrollTop - d.log.clientHeight < 40;
	d.log.append(node);
	if (stick) d.log.scrollTop = d.log.scrollHeight;
}

export function renderBtw(e: BtwEvent) {
	if (e.kind === "closed") {
		const d = drawers[e.role];
		if (d) {
			d.root.remove();
			delete drawers[e.role];
		}
		return;
	}
	const d = open(e.role);
	switch (e.kind) {
		case "user":
			d.answer = undefined;
			append(d, el("div", `${t.user} ${s.user}`, e.text));
			d.busy = true;
			d.working.hidden = false;
			break;
		case "agent":
			if (e.event.type !== "text" || e.event.parentId) break;
			if (!d.answer) {
				d.answer = { node: el("div", t.text), text: "" };
				append(d, d.answer.node);
			}
			d.answer.text += e.event.text;
			renderRich(d.answer.node, d.answer.text);
			if (d.log.scrollHeight - d.log.scrollTop - d.log.clientHeight < 120) d.log.scrollTop = d.log.scrollHeight;
			break;
		case "end":
			d.busy = false;
			d.working.hidden = true;
			d.answer = undefined;
			if (e.error) append(d, el("div", t.error, e.error));
			else if (e.stopReason !== "end_turn") append(d, el("div", t.error, `Stopped: ${e.stopReason}`));
			break;
	}
}
