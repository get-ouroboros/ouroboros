// Extension points for a fork's entry file: handlers for extra server messages, custom client messages,
// and side panels opened from a header button. Register before (or right after) importing "./main.ts":
//
//   import { addPanel, onServerMessage, sendCustom } from "@zolbooo/ouroboros-web/src/extend.ts";
//   import "@zolbooo/ouroboros-web/src/main.ts";
//   const ws = addPanel({ id: "workspace", label: "Workspace" });
//   onServerMessage("workspace", (m) => renderWorkspace(ws.body, m));

import { send } from "./connection.ts";
import { el, icon, ui } from "./dom.ts";
import s from "./extend.module.css";

/** A server message type the page does not know. */
export type CustomMessage = { type: string; [key: string]: unknown };

const handlers = new Map<string, (m: CustomMessage) => void>();

/** Handles server messages of `type` (instead of the transcript); replaces any earlier handler. Returns an unregister function. */
export function onServerMessage<M extends CustomMessage = CustomMessage>(type: string, handler: (m: M) => void): () => void {
	const h = handler as (m: CustomMessage) => void;
	handlers.set(type, h);
	return () => {
		if (handlers.get(type) === h) handlers.delete(type);
	};
}

/** Runs the handler registered for the message's type; false when there is none. */
export function dispatchCustom(m: CustomMessage): boolean {
	const h = handlers.get(m.type);
	if (!h) return false;
	h(m);
	return true;
}

/** Sends a message the server's `onMessage` option handles. */
export const sendCustom = (msg: CustomMessage) => send(msg as never);

export interface PanelOptions {
	id: string;
	/** Header button text and panel heading. */
	label: string;
	/** Button tooltip; default the label. */
	title?: string;
	/** Called each time the panel opens. */
	onOpen?: () => void;
}

export interface Panel {
	button: HTMLButtonElement;
	/** Where the fork renders its content. */
	body: HTMLDivElement;
	open(): void;
	close(): void;
	readonly isOpen: boolean;
}

const panels: Panel[] = [];

/** Adds a header button that toggles a side panel; one panel shows at a time. */
export function addPanel({ id, label, title, onOpen }: PanelOptions): Panel {
	const button = el("button", `${ui.ghost} ${s.open}`, label);
	button.type = "button";
	button.title = title ?? label;
	button.setAttribute("aria-expanded", "false");
	button.setAttribute("aria-controls", `panel-${id}`);
	const aside = el("aside", s.panel);
	aside.id = `panel-${id}`;
	aside.hidden = true;
	aside.setAttribute("aria-label", label);
	const head = aside.appendChild(el("div", s.head));
	head.append(el("h2", null, label));
	const x = head.appendChild(el("button", `${ui.ghost} ${ui.round}`));
	x.type = "button";
	x.title = "Close";
	x.append(icon("cross"));
	const body = aside.appendChild(el("div", s.body));

	const panel: Panel = {
		button,
		body,
		open() {
			for (const p of panels) if (p !== panel) p.close();
			aside.hidden = false;
			button.setAttribute("aria-expanded", "true");
			onOpen?.();
		},
		close() {
			aside.hidden = true;
			button.setAttribute("aria-expanded", "false");
		},
		get isOpen() {
			return !aside.hidden;
		},
	};
	button.addEventListener("click", () => (panel.isOpen ? panel.close() : panel.open()));
	x.addEventListener("click", () => panel.close());
	aside.addEventListener("keydown", (e) => {
		if (e.key === "Escape") panel.close();
	});
	// Before the cwd, which sits at the far right of the header.
	const top = document.getElementById("top")!;
	top.insertBefore(button, document.getElementById("cwd"));
	document.body.append(aside);
	panels.push(panel);
	return panel;
}
