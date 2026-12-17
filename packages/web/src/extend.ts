// Extension points for a fork's entry file: side panels opened from a header button, header and composer buttons,
// tool renderers, composer slash commands, pane banners, feet and cutoffs, the sidebar's group label and its session and subagent grouping, the composer's text, notification wording, and the
// pane access an extension needs. Everything about the connection (messages, state, requests) is in
// @get-ouroboros/ouroboros-client, and the dom kit and dialogs are in "@get-ouroboros/ouroboros-web/ui".
// Register before (or right after) importing "@get-ouroboros/ouroboros-web/page": panels and renderers work in either
// order, so an opt-in plugin package (such as ouroboros-terminal) can be imported from the entry file before or after the page.
//
//   import { onServerMessage, onState, request, sendCustom } from "@get-ouroboros/ouroboros-client";
//   import { addPanel } from "@get-ouroboros/ouroboros-web/extend";
//   import "@get-ouroboros/ouroboros-web/page";
//   const ws = addPanel({
//     id: "workspace", label: "Workspace", mode: "docked",
//     onOpen: () => save(true),
//     // "replaced": another panel (such as Feedback) took its place and it comes back when that one closes; keep the saved state.
//     onClose: (reason) => { if (reason === "user") save(false); },
//   });
//   onServerMessage<WorkspaceMessage>("workspace", (m) => renderWorkspace(ws.body, m));
//   onState((state) => (runButton.disabled = state.busy));
//   const files = await request<FilesMessage>({ type: "listFiles" }); // resolves with the reply echoing its id
//
// Your own drop area inside a pane: give the element a `data-drop-target` attribute. The pane's file drop zone then
// ignores dragover and drop events inside it (no pane highlight, nothing attached) and your handlers (which call
// preventDefault themselves, and may stopPropagation) take over. Dropping elsewhere in a pane attaches the files to its composer as usual.

import { $, el, ensureShell, icon, type IconName, type IconPath, ui } from "./dom.ts";
import s from "./extend.module.css";
export type { AgentGroupInfo, AgentGrouping } from "./agentGroups.ts";
/**
 * Group the sidebar's subagent list: the function gets each top-level subagent (its type, name and task) as its row
 * is added and returns the heading to list it under, or undefined to list it ungrouped, right after "Main agent".
 * Groups appear in the order their first subagent spawned; "Main agent" stays first. Rows already listed keep their
 * place, so set it at startup. By default rows are grouped by subagent type; pass undefined to stop grouping.
 *
 *   setAgentGrouping((sub) => (sub.type === "implementer" ? "Implementers" : sub.type && "Reviewers"));
 */
export { setAgentGrouping } from "./agentGroups.ts";

/**
 * Replace the transcript row of a tool with an element of your own (an interactive card, say). `render` gets each call
 * of the tool called `name` made by the pane's main agent, and is called again whenever the call's input, output or
 * status ("started", "completed", "failed", or "stopped" when the turn ended with no result) changes; repeated events
 * that change none of them don't call it. During a history replay `replay` is true: don't animate, scroll or take
 * focus. The element it returns stands in for the row, as a direct child of the turn box where the row would have been.
 * On a later call, return the same element to keep it or a new one to replace it in place; return nothing (undefined, null or false)
 * for no row at all; any other non-element is a failure. Such calls stay out of upstream's consecutive-call groups and summaries. Not offered to renderers: calls
 * inside subagents, subagent tools (Agent, Task), SubagentHandback and AskUserQuestion, which keep upstream's
 * handling. A renderer that throws is logged; if it throws on a call's first event upstream's row is used, on a later
 * one the element it returned before stays. Only calls rendered after the change are affected; pass undefined to
 * remove the renderer.
 *
 * `options.removed(call)` is called when upstream drops a call whose element was in the transcript: a rewind that
 * removed its turn, or a clear, session switch or replay that rebuilt the pane (the call may be rendered again
 * afterwards, as a new call). `call` is what the renderer was last told (`replay` is true when a replay caused it).
 * The element is detached by then. It is not called for calls that returned no element, nor when the renderer
 * replaces or removes its own element, nor on ordinary re-renders. The callback belongs to the renderer a call was
 * rendered with: setting or removing the renderer later does not change it. A callback that throws is logged.
 *
 *   setToolRenderer("ask_form", (call) => (call.status === "completed" ? resultCard(call.output) : formCard(call.id, call.input)));
 *   setToolRenderer("ask_form", render, { removed: (call) => moveCardToPreviousCall(call.id) });
 */
export { setToolRenderer, type ToolCallInfo, type ToolRenderer, type ToolRendererOptions } from "./toolRenderers.ts";

/**
 * Define a composer slash command. When the text starts with the command's name (or an alias) `run` gets the text, the
 * words after it, the attachment count and helpers to send, take the attachments or restore the text; the composer is
 * cleared first. `send(text)` sends an ordinary message through the usual routing; `sendCustom` from the client sends a
 * message of your own, which a server extension's `onMessage` (packages/server/src/extensions.ts) receives. Return false
 * to send the typed text as an ordinary message after all. A throw or rejection restores the text and flashes the error.
 * `run` is called online or not: it decides what that needs.
 *
 * A command whose name or alias is a built-in's replaces it (menu, highlight, completion and dispatch); the others are
 * listed after the built-ins and before the agent's own commands, which a command of the same name hides. When
 * `available(role)` returns false the command is not offered or highlighted for that role and the text goes as an ordinary
 * message, even if it shadows a built-in: that is how to hide a built-in. Names start with "/" and have no whitespace
 * (anything else throws); adding a name again replaces the earlier command. Returns a function that removes it.
 *
 *   addCommand({ name: "/deploy", hint: "Deploy this branch; /deploy <env>", arg: true,
 *     complete: (_r, typed) => ["staging", "prod"].filter((e) => e.startsWith(typed)).map((e) => ({ name: e, hint: `Deploy to ${e}` })),
 *     run: ({ args }) => { sendCustom({ type: "fork.deploy", env: args || "staging" }); } });
 *   addCommand({ name: "/review", hint: "Ask for a security review", run: ({ args, send }) => { send(`Review the diff for security issues. ${args}`); } });
 */
export { addCommand, type CommandContext, type ComposerCommand } from "./commands.ts";

export type { HostSessionGroup, SessionGroupAction, SessionGrouping } from "./sessionGroups.ts";
/**
 * Replace the sidebar's grouping of sessions (by folder) with your own: the function gets every session list the
 * server sends (and is called again by setSessionGrouping and refreshSessionGrouping) and returns the groups, each
 * with a key, heading, the sessions it holds, optional heading buttons (`actions`, which can be disabled with a
 * `hint`) and `empty`, the text shown when it has none. Groups show in the returned order; session rows are the
 * usual ones (pick, "⋯" menu with Close session, hotkeys numbered in display order). Folder reordering, the folder
 * "⋯" menu and the heading's "+" are not shown. Sessions you place in no group go in a last group under the
 * setSessionGroupLabel heading. Pass undefined to return to the default.
 *
 *   setSessionGrouping((sessions) => courses.map((c) => {
 *     const chats = sessions.filter((x) => x.cwd === c.dir);
 *     const full = chats.length >= 2;
 *     return { key: c.id, label: c.title, sessions: chats, empty: "No open chats",
 *       actions: [{ id: "new-chat", label: "New chat", disabled: full, hint: full ? "Close a chat to start another" : undefined,
 *         onClick: () => sendCustom({ type: "learn.newChat", workspaceId: c.id }) }] };
 *   }));
 */
export { setSessionGrouping } from "./sessionGroups.ts";
/** Render the sidebar again with the last session list, after what your grouping function reads has changed (say a new course). */
export { refreshSessionGrouping } from "./sessionGroups.ts";

let sessionGroupLabel = "Current directory";
let onSessionGroupLabel: ((label: string) => void) | undefined;

/**
 * Without a workspace root from the server, the sidebar lists every session in one group headed "Current directory"
 * (and the composer leaves out "/open"). Set that heading, or pass "" to show none; the sidebar updates at once:
 *
 *   setSessionGroupLabel("");
 */
export function setSessionGroupLabel(label: string) {
	sessionGroupLabel = label;
	onSessionGroupLabel?.(label);
}

/** For the sidebar: the lone group's current heading; `onChange` (replacing any earlier one) gets each later one. */
export function bindSessionGroupLabel(onChange?: (label: string) => void): string {
	onSessionGroupLabel = onChange;
	return sessionGroupLabel;
}

/**
 * Sets what a markdown code block's Run and Paste buttons do (the shell blocks of agent replies): `run(command, submit)`
 * puts the command somewhere (such as a terminal) and, when `submit`, runs it. Without a runner (the default) no buttons
 * are shown; pass undefined to take them away again.
 */
export { type CommandRunner, setCommandRunner } from "./markdown.ts";

let leaveSettingsHook: (() => boolean) | undefined;

/** For main.ts: the function that closes the settings page. */
export function bindLeaveSettings(leave: () => boolean) {
	leaveSettingsHook = leave;
}

/**
 * Brings the main view (panes) back when the settings page covers it, for a panel or view of your own that the user
 * just asked for. Returns whether the settings page was open.
 */
export function leaveSettings(): boolean {
	return leaveSettingsHook?.() ?? false;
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
	/**
	 * Called each time the panel opens, with whether it is docked (see Panel.docked). Focus has moved into the panel,
	 * except when it comes back after being replaced and focus was not in the panel that closed (see addPanel).
	 */
	onOpen?: (docked: boolean) => void;
	/** Called while the panel is open when it switches between docked and floating (window or sidebar resized). */
	onDockChange?: (docked: boolean) => void;
	/**
	 * Called each time the panel closes, with why: "replaced" when another panel opened in its place (it may come
	 * back when that one closes; see addPanel), "user" otherwise (its button, its close button, Escape, or
	 * `panel.close()`). Persist a closed state only for "user".
	 */
	onClose?: (reason: PanelCloseReason) => void;
}

/** Why a panel closed: "replaced" when another panel opened in its place, "user" for anything else. */
export type PanelCloseReason = "user" | "replaced";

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

/** A panel's internal show (focusing into it or not) and hide (with a reason; returns whether focus was inside). */
type PanelControl = { show(focus: boolean): void; hide(reason: PanelCloseReason): boolean };
/** The panel on show, if any. */
let openPanel: PanelControl | undefined;
/** The panel closed as "replaced" that comes back when the open panel is closed for reason "user". */
let restore: PanelControl | undefined;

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
	// Relative to the body, which an on-screen keyboard can offset (keyboard.ts adds that back in the CSS).
	document.body.style.setProperty("--panel-top", `${$("top").getBoundingClientRect().bottom - document.body.getBoundingClientRect().top}px`);
	if (!docking) return;
	const sidebar = $("sessions");
	const width = dockWidth(document.documentElement.clientWidth, sidebar?.getBoundingClientRect().width ?? 0);
	document.body.style.setProperty("--panel-width", `${width || DOCK_WIDTH}px`);
	document.body.toggleAttribute("data-panel-docked", width > 0);
}

export interface ActionButtonOptions {
	/** Becomes the button's id (`header-<id>` or `composer-<id>`). */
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

export type HeaderButtonOptions = ActionButtonOptions;
export type ComposerButtonOptions = ActionButtonOptions;

/** A header or composer action button whose label (and optional badge) can change. */
export interface ActionButton {
	button: HTMLButtonElement;
	/** Replaces the button text and accessible name (keeping a shown badge), and the tooltip (default the label). */
	setLabel(label: string, title?: string): void;
	/**
	 * Shows `text` (e.g. a count) on the button, also in its accessible name; undefined or "" removes it.
	 * `description` says what is counted in the accessible name, e.g. setBadge("3", "3 unread") reads "Inbox, 3 unread".
	 */
	setBadge(text?: string, description?: string): void;
	/** Takes the button out of the page for good. */
	remove(): void;
}

/** The part of an ActionButton shared with panel buttons. */
type LabelledButton = Omit<ActionButton, "remove">;

/** A button with optional icon, a label span and a (hidden) badge, with setLabel/setBadge over them. */
function labelledButton(label: string, title: string | undefined, iconOpt: ActionButtonOptions["icon"], cls: string): LabelledButton {
	const button = el("button", cls);
	button.type = "button";
	if (iconOpt) {
		button.append(iconOpt instanceof Element ? iconOpt : icon(iconOpt));
		button.classList.add(s.iconic!);
	}
	const text = button.appendChild(el("span", s.label, label));
	const badge = button.appendChild(el("span", s.badge));
	badge.hidden = true;
	badge.setAttribute("aria-hidden", "true");
	let current = label;
	let badgeText = "";
	let badgeDesc = "";
	// The label may be hidden on narrow screens; the accessible name stays.
	const name = () => button.setAttribute("aria-label", badgeText ? `${current}, ${badgeDesc || badgeText}` : current);
	const handle: LabelledButton = {
		button,
		setLabel(next, nextTitle) {
			current = next;
			text.textContent = next;
			button.title = nextTitle ?? next;
			name();
		},
		setBadge(t, description) {
			badgeText = t ?? "";
			badgeDesc = description ?? "";
			badge.hidden = !badgeText;
			badge.textContent = badgeText;
			name();
		},
	};
	button.title = title ?? label;
	name();
	return handle;
}

/** A header button styled like the panel buttons; inserted before the cwd. */
function headerButton(label: string, title: string | undefined, iconOpt: ActionButtonOptions["icon"], cls: string): LabelledButton {
	ensureShell();
	const handle = labelledButton(label, title, iconOpt, `${cls} ${s.open}`);
	// Before the cwd, which sits at the far right of the header; buttons keep call order.
	$("top").insertBefore(handle.button, $("cwd"));
	return handle;
}

/**
 * Adds a plain action button to the page header (after earlier header and panel buttons). Returns a handle
 * (since 0.7; earlier versions returned the button itself, now `handle.button`).
 */
export function addHeaderButton({ id, label, title, icon: iconOpt, primary, onClick }: ActionButtonOptions): ActionButton {
	const handle = headerButton(label, title, iconOpt, primary ? `${ui.primary} ${s.action}` : ui.ghost!);
	handle.button.id = `header-${id}`;
	if (onClick) handle.button.addEventListener("click", onClick);
	return { ...handle, remove: () => handle.button.remove() };
}

const composerButtons: HTMLButtonElement[] = [];
let composerSend: HTMLButtonElement | undefined;
let composerInput: HTMLTextAreaElement | undefined;

/**
 * For main.ts: (re)places the composer buttons just before `send`, the primary pane's Send button, in call order,
 * and records the primary pane's input for setComposerText.
 * Called after each state, so the buttons follow the primary pane when panes are made or the primary changes.
 */
export function placeComposerButtons(sendButton: HTMLButtonElement | undefined, input?: HTMLTextAreaElement) {
	composerSend = sendButton;
	composerInput = input;
	if (!sendButton || !composerButtons.length) return;
	const inPlace = composerButtons.every((b, i) => b.nextElementSibling === (composerButtons[i + 1] ?? sendButton));
	if (!inPlace) sendButton.before(...composerButtons);
}

/**
 * Adds an action button to the primary pane's composer bar, just before Send (after earlier composer buttons).
 * It stays there when panes are rebuilt. It keeps its label whole (up to a max-width); the model picker and toggles shrink first to keep Send on the row.
 */
export function addComposerButton({ id, label, title, icon: iconOpt, primary, onClick }: ActionButtonOptions): ActionButton {
	const handle = labelledButton(label, title, iconOpt, `${primary ? ui.primary : ui.ghost} ${s.composerAction}`);
	handle.button.id = `composer-${id}`;
	if (onClick) handle.button.addEventListener("click", onClick);
	composerButtons.push(handle.button);
	placeComposerButtons(composerSend);
	return {
		...handle,
		remove() {
			const i = composerButtons.indexOf(handle.button);
			if (i >= 0) composerButtons.splice(i, 1);
			handle.button.remove();
		},
	};
}

/**
 * Adds a header button that toggles a side panel. One panel shows at a time: opening one while another is open
 * closes that one with reason "replaced", and it comes back (its onOpen runs again) when the new one is closed for
 * reason "user". When the new one is itself replaced before that, the panel opened after it takes over: only the
 * first panel of such a chain comes back, not the ones that stood in for it. Opening or closing the replaced panel
 * yourself (its button or `open()`/`close()`) in the meantime cancels its return. A returning panel takes focus only
 * if focus was inside the panel that closed (e.g. Escape there); otherwise focus stays where it was.
 */
export function addPanel({ id, label, title, icon: iconOpt, mode = "overlay", onOpen, onClose, onDockChange }: PanelOptions): Panel {
	const labelled = headerButton(label, title, iconOpt, ui.ghost!);
	const { button } = labelled;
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
	const show = (focus: boolean) => {
		openPanel = control;
		aside.hidden = false;
		button.setAttribute("aria-expanded", "true");
		track(true);
		if (focus) ([header, body, footer].map((part) => part.querySelector<HTMLElement>(FOCUSABLE)).find(Boolean) ?? aside).focus();
		onOpen?.(panel.docked);
	};
	/** Hides the panel and reports whether focus was inside it (it then moves to the button). */
	const hide = (reason: PanelCloseReason) => {
		const had = aside.contains(document.activeElement);
		if (openPanel === control) openPanel = undefined;
		aside.hidden = true;
		button.setAttribute("aria-expanded", "false");
		track(false);
		if (had) button.focus();
		onClose?.(reason);
		return had;
	};
	const control: PanelControl = { show, hide };
	const panel: Panel = {
		button,
		header,
		body,
		footer,
		open() {
			if (panel.isOpen) return;
			// Opened on purpose: it no longer waits to come back.
			if (restore === control) restore = undefined;
			const current = openPanel;
			if (current) {
				// A stand-in being replaced hands the panel waiting to come back to this one.
				restore ??= current;
				current.hide("replaced");
			} else restore = undefined;
			show(true);
		},
		close() {
			if (!panel.isOpen) {
				// Closed on purpose while replaced: it stays closed.
				if (restore === control) restore = undefined;
				return;
			}
			const back = restore;
			restore = undefined;
			const had = hide("user");
			// Unless onClose opened a panel itself.
			if (back && !openPanel) back.show(had);
		},
		setBadge: labelled.setBadge,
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
	return panel;
}

export interface ComposerTextOptions {
	/** Focus the composer, with the caret at the end (default true). */
	focus?: boolean;
	/** Keep an existing draft and add the text after it, on a new paragraph (default false: replace the draft). */
	keepDraft?: boolean;
}

/**
 * Puts `text` into the primary pane's composer (replacing the draft unless `keepDraft`), without sending it.
 * Returns false when there is no composer yet (before the first state).
 */
export function setComposerText(text: string, { focus = true, keepDraft = false }: ComposerTextOptions = {}): boolean {
	const input = composerInput;
	if (!input) return false;
	const draft = keepDraft ? input.value.trimEnd() : "";
	input.value = draft ? `${draft}\n\n${text}` : text;
	// Lets the pane save the draft and resize, as typing does.
	input.dispatchEvent(new Event("input", { bubbles: true }));
	if (focus) {
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
	}
	return true;
}

/**
 * Keep an element (a card, a notice) as the first child of a role's pane log, above the conversation. The log is rebuilt
 * on every session switch, replay, clear and rewind; the banner is put back each time, including in a pane created later.
 * While the log holds only the banner the pane stays scrolled to the top, so a tall banner is not scrolled away; once
 * messages arrive it follows the bottom as usual. Pass undefined to remove it. The element is yours to update; keep
 * one element rather than replacing it. An element is the banner of one role: setting it for a second role moves it. Upstream's own code ignores it when counting or finding messages.
 *
 *   const card = document.createElement("div");
 *   card.textContent = "Welcome to the lobby.";
 *   setPaneBanner("builder", card);
 *   setPaneBanner("builder", undefined); // later: remove it
 */
export { setPaneBanner } from "./paneBanner.ts";

/**
 * Pin an element to the end of a role's pane log, below the conversation: it stays last as entries are added, replayed,
 * rewound or cleared, and across session switches, and the pane's log follows it like any other entry. Queued steers
 * ("Queued for when this turn ends") still sit below it as the very last thing, so they keep reading as about to be
 * sent. Pass undefined to remove it. The element is yours to update; keep one element rather than replacing it (it is
 * kept attached across rebuilds, so a focused input in it survives). An element is the foot of one role: setting it for
 * a second role moves it. Works for a pane created later.
 *
 *   setPaneFoot("tester", answerForm);
 *   setPaneFoot("tester", undefined); // later: remove it
 */
export { setPaneFoot } from "./paneBanner.ts";

/**
 * Hide a role's transcript before one tool call, for a closed-book test where the learner must not scroll back. Every
 * entry before the one holding the call (its tool row or group, or the element a setToolRenderer renderer returned for it)
 * is hidden (`hidden` and `inert`, so also unfocusable, unselectable and out of find-in-page), including what came
 * earlier in the same turn, and `placeholder()` is shown in their place (called once per cutoff; the element is reused
 * after rebuilds). It is applied again after every replay, rewind, session switch and new entry. A pane banner stays
 * visible. While the call id is not in the log (yet, or after a rewind removed it) nothing is hidden. Pass undefined to
 * restore everything. Hidden entries carry a `data-cutoff` attribute.
 *
 * `{ all: true, placeholder }` hides the whole transcript instead, for when there is no call to anchor on (the other
 * chats of a workspace while a test is open in one of them): every entry of the log is hidden, including the ones
 * that arrive later, except the pane banner, the pane foot (setPaneFoot), queued steers (the learner's own just-sent
 * messages, which are not history) and the placeholder. The placeholder is shown even when the log is empty, right
 * after the banner and before the first entry (or the foot).
 *
 *   setPaneCutoff("tester", { before: call.id, placeholder: () => notice("Earlier messages are hidden during the test.") });
 *   setPaneCutoff("tester", undefined); // later: show them again
 *   setPaneCutoff("builder", { all: true, placeholder: () => notice("Closed-book test in progress.") });
 */
export { setPaneCutoff, type PaneCutoff } from "./paneCutoff.ts";

/**
 * Reword the notifications the page shows for the shown session's events (a turn or loop ended, the agent asks a
 * question or a permission, or notify_user). The function gets the event and whether a loop is running (its turns
 * end without a notification) and returns the notification, or undefined for none; wrap `eventNotification` (from
 * "@get-ouroboros/ouroboros-protocol") to reword only some events. `kind` still sets how the phone notification is
 * prioritised and tagged. A function that throws is logged and shows no notification. Pass undefined to restore the
 * default. Give the same function to the server's `notification` option (startServer) so the phone and the page say
 * the same thing; sessions not on show are worded by `setWaitingText`.
 *
 *   setNotificationText((e, inLoop) =>
 *     e.type === "turn-end" && !inLoop ? { title: "Tutor replied", detail: "Your tutor is waiting for your answer.", kind: "done" } : eventNotification(e, inLoop));
 */
export { setNotificationText } from "./notify.ts";

/**
 * Reword the notification for a session not on show that started waiting on the user (a question or a permission).
 * The function gets what it waits on and the session's summary and returns `{ title, detail }`, or undefined for no
 * notification. A notification is shown again when its title or detail changes. A function that throws is logged and
 * shows nothing. Pass undefined to restore the default ("Needs you"; the permission detail or "Has a question for you").
 *
 *   setWaitingText((w) => ({ title: "Your tutor is waiting", detail: w.kind === "question" ? "Your tutor asked you a question." : w.detail }));
 */
export { setWaitingText } from "./notify.ts";
export type { NotificationText, WaitingNotification, WaitingText } from "@get-ouroboros/ouroboros-protocol";
