// Extension points for a fork's entry file: handlers for extra (or observers of known) server messages, observers of the session state,
// the connection, custom client messages, and side panels opened from a header button.
// Register before (or right after) importing "./main.ts":
//
//   import { addPanel, onServerMessage, onState, sendCustom } from "@zolbooo/ouroboros-web/src/extend.ts";
//   import "@zolbooo/ouroboros-web/src/main.ts";
//   const ws = addPanel({ id: "workspace", label: "Workspace", mode: "docked" });
//   onServerMessage<WorkspaceMessage>("workspace", (m) => renderWorkspace(ws.body, m));
//   onState((state) => (runButton.disabled = state.busy));

import type { SessionState } from "@zolbooo/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, ensureShell, icon, type IconName, ui } from "./dom.ts";
import s from "./extend.module.css";

/** Any server or client message: an object with a `type`. Interfaces need no index signature. */
export type CustomMessage = { type: string };

/** Per type: the handler (replacing for types main.ts does not know, observing for the rest). */
const handlers = new Map<string, (m: CustomMessage) => void>();
const stateHandlers = new Set<(state: SessionState) => void>();
const connectionHandlers = new Set<(online: boolean) => void>();

/** Runs every handler, so one that throws does not stop the others or the page. */
function each<T>(fns: Iterable<(v: T) => void>, v: T) {
	for (const fn of Array.from(fns)) {
		try {
			fn(v);
		} catch (e) {
			console.error(e);
		}
	}
}

/**
 * Handles server messages of `type`. For a type the page does not know, the handler replaces the transcript's
 * handling (one per type; a later registration replaces an earlier one). For a type the page knows (such as
 * `rejected`, `state` or `sessions`), the handler observes it: the page's own handling still runs. Returns an unregister function.
 */
export function onServerMessage<M extends { type: string } = CustomMessage>(type: M["type"], handler: (m: M) => void): () => void {
	const h = handler as unknown as (m: CustomMessage) => void;
	handlers.set(type, h);
	return () => {
		if (handlers.get(type) === h) handlers.delete(type);
	};
}

/** Called with each session state the server sends, after the page has rendered it. Returns an unregister function. */
export function onState(handler: (state: SessionState) => void): () => void {
	stateHandlers.add(handler);
	return () => void stateHandlers.delete(handler);
}

/** Called with true when the connection opens and false when it drops. Returns an unregister function. */
export function onConnection(handler: (online: boolean) => void): () => void {
	connectionHandlers.add(handler);
	return () => void connectionHandlers.delete(handler);
}

/** For main.ts: a live server message the page handled itself; its onServerMessage handler observes it. */
export function observeMessage(m: CustomMessage) {
	const h = handlers.get(m.type);
	if (h) each([h], m);
}

/** For main.ts: a state was rendered. */
export const notifyState = (state: SessionState) => each(stateHandlers, state);
/** For main.ts: the connection opened (true) or dropped (false). */
export const notifyConnection = (online: boolean) => each(connectionHandlers, online);

/** Runs the handler registered for an unknown message type; false when there is none. */
export function dispatchCustom(m: CustomMessage): boolean {
	const h = handlers.get(m.type);
	if (!h) return false;
	h(m);
	return true;
}

/** Sends a message the server's `onMessage` option handles. */
export const sendCustom = <M extends { type: string }>(msg: M) => send(msg as never);

export interface PanelOptions {
	id: string;
	/** Header button text and panel heading. */
	label: string;
	/** Button tooltip; default the label. */
	title?: string;
	/** An icon shown before the button text: one of the built-in names, or your own SVG element. */
	icon?: IconName | SVGElement;
	/** overlay (default): floats over the page. docked: sits beside the panes, which narrow to make room. */
	mode?: "overlay" | "docked";
	/** Called each time the panel opens, after focus moved into it. */
	onOpen?: () => void;
	/** Called each time the panel closes. */
	onClose?: () => void;
}

export interface Panel {
	button: HTMLButtonElement;
	/** Fixed above the body (tabs, filters); empty and hidden until it has content. */
	header: HTMLDivElement;
	/** Where the fork renders its content; the only part that scrolls. */
	body: HTMLDivElement;
	/** Fixed below the body (actions); empty and hidden until it has content. */
	footer: HTMLDivElement;
	open(): void;
	close(): void;
	/** Shows `text` (e.g. a count) on the header button, also in its accessible name; undefined or "" removes it. */
	setBadge(text?: string): void;
	readonly isOpen: boolean;
}

const panels: Panel[] = [];

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Adds a header button that toggles a side panel; one panel shows at a time. */
export function addPanel({ id, label, title, icon: iconOpt, mode = "overlay", onOpen, onClose }: PanelOptions): Panel {
	ensureShell();
	const button = el("button", `${ui.ghost} ${s.open}`);
	button.type = "button";
	if (iconOpt) button.append(typeof iconOpt === "string" ? icon(iconOpt) : iconOpt);
	button.append(el("span", null, label));
	const badge = button.appendChild(el("span", s.badge));
	badge.hidden = true;
	button.title = title ?? label;
	button.setAttribute("aria-expanded", "false");
	button.setAttribute("aria-controls", `panel-${id}`);
	const aside = el("aside", `${s.panel}${mode === "docked" ? ` ${s.docked}` : ""}`);
	aside.id = `panel-${id}`;
	aside.hidden = true;
	aside.tabIndex = -1;
	aside.setAttribute("aria-label", label);
	const head = aside.appendChild(el("div", s.head));
	head.append(el("h2", null, label));
	const x = head.appendChild(el("button", `${ui.ghost} ${ui.round}`));
	x.type = "button";
	x.title = "Close";
	x.setAttribute("aria-label", `Close ${label}`);
	x.append(icon("cross"));
	const header = aside.appendChild(el("div", s.header));
	const body = aside.appendChild(el("div", s.body));
	const footer = aside.appendChild(el("div", s.footer));

	const setDocked = (on: boolean) => {
		if (mode !== "docked") return;
		document.body.toggleAttribute("data-panel-docked", on);
		if (on) document.body.style.setProperty("--panel-top", `${$("top").getBoundingClientRect().bottom}px`);
	};
	const panel: Panel = {
		button,
		header,
		body,
		footer,
		open() {
			if (panel.isOpen) return;
			for (const p of panels) if (p !== panel) p.close();
			aside.hidden = false;
			button.setAttribute("aria-expanded", "true");
			setDocked(true);
			// Focus the first control in the panel's own content, else the panel itself.
			const first = [header, body, footer].map((part) => part.querySelector<HTMLElement>(FOCUSABLE)).find(Boolean);
			(first ?? aside).focus();
			onOpen?.();
		},
		close() {
			if (!panel.isOpen) return;
			const had = aside.contains(document.activeElement);
			aside.hidden = true;
			button.setAttribute("aria-expanded", "false");
			setDocked(false);
			if (had) button.focus();
			onClose?.();
		},
		setBadge(text?: string) {
			badge.hidden = !text;
			badge.textContent = text ?? "";
			if (text) button.setAttribute("aria-label", `${label} (${text})`);
			else button.removeAttribute("aria-label");
		},
		get isOpen() {
			return !aside.hidden;
		},
	};
	button.addEventListener("click", () => (panel.isOpen ? panel.close() : panel.open()));
	x.addEventListener("click", () => panel.close());
	aside.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || e.defaultPrevented) return;
		e.preventDefault();
		panel.close();
	});
	// Before the cwd, which sits at the far right of the header.
	$("top").insertBefore(button, $("cwd"));
	document.body.append(aside);
	panels.push(panel);
	return panel;
}
