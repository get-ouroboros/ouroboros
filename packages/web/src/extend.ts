// Extension points for a fork's entry file: handlers for extra (or observers of known) server messages, observers of the session state,
// the connection, custom client messages, and side panels opened from a header button.
// Register before (or right after) importing "./main.ts":
//
//   import { addPanel, onServerMessage, onState, request, sendCustom } from "@zolbooo/ouroboros-web/src/extend.ts";
//   import "@zolbooo/ouroboros-web/src/main.ts";
//   const ws = addPanel({ id: "workspace", label: "Workspace", mode: "docked" });
//   onServerMessage<WorkspaceMessage>("workspace", (m) => renderWorkspace(ws.body, m));
//   onState((state) => (runButton.disabled = state.busy));
//   const files = await request<FilesMessage>({ type: "listFiles" }); // resolves with the reply echoing its id

import type { SessionState } from "@zolbooo/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, ensureShell, icon, type IconName, type IconPath, ui } from "./dom.ts";
import s from "./extend.module.css";

/** Any server or client message: an object with a `type`. Interfaces need no index signature. */
export type CustomMessage = { type: string };

/**
 * Per type, the registered handlers in registration order. For a type main.ts knows they all observe it;
 * for one it does not, only the latest handles it (a later registration replaces an earlier one).
 */
const handlers = new Map<string, ((m: CustomMessage) => void)[]>();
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
 * handling (one per type; a later registration replaces an earlier one until it is unregistered). For a type the
 * page knows (such as `rejected`, `state` or `sessions`), the handler observes it: the page's own handling still
 * runs, and every handler registered for the type runs, none replacing another. Returns an unregister function.
 */
export function onServerMessage<M extends { type: string } = CustomMessage>(type: M["type"], handler: (m: M) => void): () => void {
	const h = handler as unknown as (m: CustomMessage) => void;
	const list = handlers.get(type) ?? [];
	// The same function registered twice still gets one call per message (and one unregister removes it).
	handlers.set(type, [...list.filter((x) => x !== h), h]);
	return () => {
		const rest = (handlers.get(type) ?? []).filter((x) => x !== h);
		if (rest.length) handlers.set(type, rest);
		else handlers.delete(type);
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

/** For main.ts: a live server message the page handled itself; every onServerMessage handler for its type observes it. */
export function observeMessage(m: CustomMessage) {
	settleRequest(m);
	const list = handlers.get(m.type);
	if (list) each(list, m);
}

/** For main.ts: a state was rendered. */
export const notifyState = (state: SessionState) => each(stateHandlers, state);
/** For main.ts: the connection opened (true) or dropped (false). */
export function notifyConnection(online: boolean) {
	if (!online) {
		const waiting = [...pending.values()];
		pending.clear();
		for (const p of waiting) p.reject(new Error("connection lost"));
	}
	each(connectionHandlers, online);
}

/** Runs the handler registered for an unknown message type; false when there is none. */
export function dispatchCustom(m: CustomMessage): boolean {
	settleRequest(m);
	const h = handlers.get(m.type)?.at(-1);
	if (!h) return false;
	h(m);
	return true;
}

let lastId = 0;
/** A fresh request id, unique within the page. */
const newId = () => `r${Date.now().toString(36)}-${(++lastId).toString(36)}`;

/**
 * Sends a message the server's `onMessage` option (or a built-in handler) handles, with a generated string `id`
 * (unless `msg` has one) that the server echoes on its direct reply and on `rejected`. Returns that id.
 */
export function sendCustom<M extends { type: string; id?: string }>(msg: M): string {
	const id = msg.id ?? newId();
	send({ ...msg, id } as never);
	return id;
}

/** A server message answering a request: it echoes the request's id. */
export type Reply<M extends { type: string } = CustomMessage> = M & { id: string };
/** A request the server refused: `rejected` echoing the request's id. The rejection's `message` is the error's message. */
export class RequestRejected extends Error {
	constructor(readonly reply: Reply<{ type: "rejected"; message?: string }>) {
		super(reply.message ?? "rejected");
		this.name = "RequestRejected";
	}
}

const pending = new Map<string, { resolve: (m: Reply) => void; reject: (e: Error) => void }>();

/** Settles the request a server message answers, if any: `rejected` rejects it, any other type resolves it. */
function settleRequest(m: CustomMessage) {
	const id = (m as { id?: unknown }).id;
	if (typeof id !== "string") return;
	const p = pending.get(id);
	if (!p) return;
	pending.delete(id);
	if (m.type === "rejected") p.reject(new RequestRejected(m as Reply<{ type: "rejected"; message?: string }>));
	else p.resolve(m as Reply);
}

/**
 * Sends `msg` like sendCustom and resolves with the first server message echoing its id; rejects with
 * RequestRejected on a `rejected` echoing it, with a timeout error after `timeoutMs` (default 30s; 0 waits
 * forever), and when the connection drops. Handlers registered for the reply's type still run.
 */
export function request<R extends { type: string } = CustomMessage>(
	msg: { type: string; id?: string },
	{ timeoutMs = 30_000 }: { timeoutMs?: number } = {},
): Promise<Reply<R>> {
	const id = msg.id ?? newId();
	return new Promise<Reply<R>>((resolve, reject) => {
		const timer = timeoutMs > 0 ? setTimeout(() => pending.delete(id) && reject(new Error(`request ${msg.type} timed out`)), timeoutMs) : undefined;
		const done = <T>(fn: (v: T) => void) => (v: T) => {
			clearTimeout(timer);
			fn(v);
		};
		pending.set(id, { resolve: done(resolve as (m: Reply) => void), reject: done(reject) });
		try {
			sendCustom({ ...msg, id });
		} catch (e) {
			pending.get(id)?.reject(e as Error);
			pending.delete(id);
		}
	});
}

export interface PanelOptions {
	id: string;
	/** Header button text and panel heading. */
	label: string;
	/** Button tooltip; default the label. */
	title?: string;
	/**
	 * An icon shown before the button text: one of the built-in names, a custom path (`{ d: "M2 2h12" }`, drawn on
	 * a 16x16 grid like the built-ins), or your own SVG element. With an icon, narrow screens show the button icon-only.
	 */
	icon?: IconName | IconPath | SVGElement;
	/**
	 * overlay (default): floats over the page. docked: sits beside the panes, which narrow to make room; when that
	 * would leave the panes narrower than 360px (small windows, or the sessions sidebar taking the room) it floats instead.
	 */
	mode?: "overlay" | "docked";
	/** Called each time the panel opens, after focus moved into it, with whether it is docked (see Panel.docked). */
	onOpen?: (docked: boolean) => void;
	/** Called while the panel is open when it switches between docked and floating (window or sidebar resized). */
	onDockChange?: (docked: boolean) => void;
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
	/**
	 * Shows `text` (e.g. a count) on the header button, also in its accessible name; undefined or "" removes it.
	 * `description` says what is counted in the accessible name, e.g. setBadge("3", "3 unread") reads "Inbox, 3 unread".
	 */
	setBadge(text?: string, description?: string): void;
	readonly isOpen: boolean;
	/**
	 * True while the panel is open and docked beside the panes (body[data-panel-docked]); false while it is closed,
	 * floats over the page (overlay mode), or is docked mode but too wide to fit and so floats.
	 */
	readonly docked: boolean;
}

const panels: Panel[] = [];

const NOT_SKIPPED = ':not([tabindex="-1"])';
/** Controls reachable with Tab: disabled ones and those taken out of the tab order with tabindex="-1" are skipped. */
const FOCUSABLE = [
	"button:not([disabled])",
	"[href]",
	"input:not([disabled]):not([type=hidden])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	"[tabindex]",
]
	.map((sel) => sel + NOT_SKIPPED)
	.join(", ");

/** The docked panel's full width (matches extend.module.css), the narrowest it may shrink to, and the narrowest the panes may get beside it. */
export const DOCK_WIDTH = 420;
export const MIN_DOCK_WIDTH = 360;
export const MIN_PANES_WIDTH = 360;

/** The docked panel's width beside the panes: up to DOCK_WIDTH, narrowed so the panes keep MIN_PANES_WIDTH; 0 when even MIN_DOCK_WIDTH does not fit. */
export function dockWidth(viewport: number, sidebar: number): number {
	const room = viewport - sidebar - MIN_PANES_WIDTH;
	return room < MIN_DOCK_WIDTH ? 0 : Math.min(DOCK_WIDTH, room);
}

/** Whether a docked panel fits beside the panes (at MIN_DOCK_WIDTH or wider) leaving them at least MIN_PANES_WIDTH. */
export const dockFits = (viewport: number, sidebar: number) => dockWidth(viewport, sidebar) > 0;

/** While a panel is open: tracks the header's height (it can wrap) and, for a docked one, whether and how wide it docks. */
function layoutPanel(docking: boolean) {
	document.body.style.setProperty("--panel-top", `${$("top").getBoundingClientRect().bottom}px`);
	if (!docking) return;
	const sidebar = $("sessions");
	const width = dockWidth(document.documentElement.clientWidth, sidebar?.getBoundingClientRect().width ?? 0);
	document.body.style.setProperty("--panel-width", `${width || DOCK_WIDTH}px`);
	document.body.toggleAttribute("data-panel-docked", width > 0);
}

export interface HeaderButtonOptions {
	/** Becomes the button's id (`header-<id>`). */
	id: string;
	/** Button text and accessible name. */
	label: string;
	/** Tooltip; default the label. */
	title?: string;
	/** As PanelOptions.icon: with an icon, narrow screens show the button icon-only. */
	icon?: IconName | IconPath | SVGElement;
	/** Accent (primary) style instead of the quiet one panel buttons use. */
	primary?: boolean;
	onClick?: (e: MouseEvent) => void;
}

/** A header button with optional icon, styled like the panel buttons; inserted before the cwd. */
function headerButton(label: string, title: string | undefined, iconOpt: HeaderButtonOptions["icon"], cls: string): HTMLButtonElement {
	ensureShell();
	const button = el("button", `${cls} ${s.open}`);
	button.type = "button";
	if (iconOpt) {
		button.append(iconOpt instanceof Element ? iconOpt : icon(iconOpt));
		button.classList.add(s.iconic!);
	}
	button.append(el("span", s.label, label));
	button.title = title ?? label;
	// The label may be hidden on narrow screens; the accessible name stays.
	button.setAttribute("aria-label", label);
	// Before the cwd, which sits at the far right of the header; buttons keep call order.
	$("top").insertBefore(button, $("cwd"));
	return button;
}

/** Adds a plain action button to the page header (after earlier header and panel buttons). Returns the button. */
export function addHeaderButton({ id, label, title, icon: iconOpt, primary, onClick }: HeaderButtonOptions): HTMLButtonElement {
	const button = headerButton(label, title, iconOpt, primary ? `${ui.primary} ${s.action}` : ui.ghost!);
	button.id = `header-${id}`;
	if (onClick) button.addEventListener("click", onClick);
	return button;
}

/** Adds a header button that toggles a side panel; one panel shows at a time. */
export function addPanel({ id, label, title, icon: iconOpt, mode = "overlay", onOpen, onClose, onDockChange }: PanelOptions): Panel {
	const button = headerButton(label, title, iconOpt, ui.ghost!);
	const badge = button.appendChild(el("span", s.badge));
	badge.hidden = true;
	badge.setAttribute("aria-hidden", "true");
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

	let resize: ResizeObserver | undefined;
	let wasDocked = false;
	const layout = () => {
		layoutPanel(mode === "docked");
		const now = panel.docked;
		if (now === wasDocked) return;
		wasDocked = now;
		try {
			onDockChange?.(now);
		} catch (e) {
			console.error(e);
		}
	};
	const track = (on: boolean) => {
		resize?.disconnect();
		resize = undefined;
		window.removeEventListener("resize", layout);
		if (!on) {
			if (mode === "docked") {
				document.body.removeAttribute("data-panel-docked");
				document.body.style.removeProperty("--panel-width");
			}
			wasDocked = false;
			return;
		}
		layoutPanel(mode === "docked");
		wasDocked = panel.docked;
		window.addEventListener("resize", layout);
		if (typeof ResizeObserver !== "undefined") {
			resize = new ResizeObserver(layout);
			resize.observe($("top"));
			const sidebar = $("sessions");
			if (sidebar) resize.observe(sidebar);
		}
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
			track(true);
			([header, body, footer].map((part) => part.querySelector<HTMLElement>(FOCUSABLE)).find(Boolean) ?? aside).focus();
			onOpen?.(panel.docked);
		},
		close() {
			if (!panel.isOpen) return;
			const had = aside.contains(document.activeElement);
			aside.hidden = true;
			button.setAttribute("aria-expanded", "false");
			track(false);
			if (had) button.focus();
			onClose?.();
		},
		setBadge(text?: string, description?: string) {
			badge.hidden = !text;
			badge.textContent = text ?? "";
			button.setAttribute("aria-label", text ? `${label}, ${description || text}` : label);
		},
		get isOpen() {
			return !aside.hidden;
		},
		get docked() {
			return mode === "docked" && !aside.hidden && document.body.hasAttribute("data-panel-docked");
		},
	};
	button.addEventListener("click", () => (panel.isOpen ? panel.close() : panel.open()));
	x.addEventListener("click", () => panel.close());
	aside.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || e.defaultPrevented) return;
		e.preventDefault();
		panel.close();
	});
	document.body.append(aside);
	panels.push(panel);
	return panel;
}
