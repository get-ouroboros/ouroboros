// One pane per role: header, transcript log, and the composer with its model/effort pickers.

import { agentCommandRows, type Reply, request, RequestRejected, agyBaseOf, completeImplementer, customSpec, dropPendingDraft, EFFORTS, effortSliderStops, filterEntries, GROUP_LABEL, hasLoop, implementerModelChoices, implementerModelName, isAgentCommand, isOnline, KIND_LABEL, loopEnabled, lowerLabel, modelEffortLabel, modelEntries, paneRoles, prettyModel, primaryRole, readOnlyCanRun, requestRoleCommands, roleCommands, roleLabel, send, sessionId, slashCompletes, stageTab, store, stripEffort } from "@get-ouroboros/ouroboros-client";
import type { ServerMessage } from "@get-ouroboros/ouroboros-protocol";
import { type ClientMessage, type ContextUsage, contextBreakdown, contextLevel, contextPercent, contextTitle, DEFAULT_PASSES, type Effort, IMPLEMENTER_MODELS, type ImplementerSettings, isValidImplementerModel, isValidPasses, isValidRounds, normalizeSessionTitle, type Finish, formatTokens, parseAgyEffort, type Role } from "@get-ouroboros/ouroboros-protocol";
import { type Attachments, initAttachments, type Taken } from "./attachments.ts";
import c from "./composer.module.css";
import { type CommandContext, commandWords, listCommands, onCommandsChange, ownCommandNames as ownNames, resolveCommand } from "./commands.ts";
import { flash } from "./flash.ts";
import { $, autoFocus, cap, el, icon, type IconName, ui } from "./dom.ts";
import s from "./panes.module.css";
import { appendToLog } from "./logFoot.ts";
import type { ToolData } from "./transcript.ts";
import { answerNotify, shouldOfferNotify } from "./notify.ts";
import { beginPending, type PendingHandle } from "./pendingUpload.ts";
import { renderUsage } from "./usage.ts";
import { askBtw } from "./btw.ts";
import { closeCurrentSession, closeFolderChoices, closeTyped, hasWorkspace, newSessionHere, openChoices, openTyped } from "./sidebar.ts";
import { confirmDialog } from "./confirm.ts";
import { parseRepeatCommand } from "./repeatCommand.ts";
import { parseRemoteCommand, remoteControlAvailable } from "./remoteCommand.ts";
import type { CustomCall } from "./toolRenderers.ts";
import tr from "./transcript.module.css";
import { initMessageRail } from "./messageRail.ts";
import { bannerAlone, paneLogChanged, registerPaneLog } from "./paneBanner.ts";
import { paneCutoffChanged, registerCutoffPane } from "./paneCutoff.ts";
import { type StopControls, wakeupState } from "./tasks.ts";
import { isTextEntry, NO_TEXT, stopPane } from "./stopKeys.ts";

/** REPL commands offered by the composer's autocomplete. `complete` offers the argument choices for what is typed so far
 *  (lowercased; `raw` as typed); one that has to fetch them returns what it has and calls `refresh` once they arrive. */
type Complete = (role: Role, typed: string, raw: string, refresh: () => void) => { name: string; hint: string }[];
/** The finish modes a composer command can set (`finish`: the mode it sets, as the finish selector does). */
type CommandFinish = Exclude<Finish, "custom">;
/** twoWords: `complete` also gets a second word (e.g. "/model implementer <model>"). path: the choices are folders, and
 *  typing "/" after part of a name picks the selected one and adds the slash. status: the current setting, shown after the hint.
 *  aliases: shorter names that run the same command; the menu lists them in brackets after the name and matches them too. */
const COMMANDS: { name: string; aliases?: string[]; hint: string; arg?: boolean; complete?: Complete; twoWords?: boolean; path?: boolean; finish?: CommandFinish; status?: () => string | undefined; available?: (role: Role) => boolean }[] = [
	{ name: "/new", hint: "Open a new chat in this folder; /new <prompt> also sends it there", arg: true },
	{ name: "/fork", hint: "Continue this chat in a new one, leaving this one as it is; /fork <prompt> also sends it there", arg: true },
	{ name: "/rename", hint: "Rename this chat; /rename <name>, or /rename alone to show its name", arg: true },
	{ name: "/clear", hint: "Reset this agent" },
	{ name: "/clear-all", aliases: ["/ca"], hint: "Reset every agent" },
	{ name: "/exit", hint: "Close this chat" },
	// No arg flag: picking /close leaves no space, so Enter closes this chat's folder; a typed space offers the others.
	{ name: "/close", hint: "Close this chat's folder and its chats; /close <folder> closes another open folder", complete: (_r, _t, raw) => closeFolderChoices(raw), available: hasWorkspace },
	{ name: "/continue", hint: "Pick up this agent's stopped, failed or cut-off turn where it left off" },
	{ name: "/open", hint: "Open a new chat in a subfolder; /open <folder>, relative to this chat's", arg: true, complete: (_r, _t, raw, refresh) => openChoices(raw, refresh), path: true, available: hasWorkspace },
	{ name: "/restart", hint: "Restart the server, resuming every chat", available: () => store.restartable },
	{ name: "/btw", hint: "Ask a side question without interrupting", arg: true, available: (role) => !store.state?.roles[role]?.sideChatOff },
	{ name: "/after", hint: "Send once the loop or current turn finishes; /after /tag [push] tags then", arg: true },
	{ name: "/question", aliases: ["/q"], hint: "Ask a question as a plain message, without starting a loop", arg: true },
	{ name: "/loop", hint: "Toggle the loop; /loop <n> turns it on with n review rounds", arg: true, status: loopStatus },
	{ name: "/loop-review", aliases: ["/lr"], hint: `Run review rounds and delivery on what the builder has already done, up to ${DEFAULT_PASSES} times; /loop-review <prompt> gives the reviewer instructions, /loop-review <n> [prompt] sets the number, and a clean first review ends early`, arg: true, available: hasLoop },
	{ name: "/review", hint: "Run review rounds on what the builder has already done (starts alongside a running builder turn, or the loop's build or apply steps); /review <prompt> also gives the reviewer instructions, in a running loop for its next rounds", arg: true },
	{ name: "/ship", hint: "Deliver the changes now as the finish setting says (commits or a pull request), without more review rounds", available: hasLoop },
	// Below /ship so that "/s" still completes to it first.
	{ name: "/super-loop", aliases: ["/sl"], hint: `Run the whole loop up to ${DEFAULT_PASSES} times, sending one prompt to the builder; /super-loop <n> <prompt> sets the number, and a clean first review ends early`, arg: true, available: hasLoop },
	{ name: "/research", hint: "Toggle research mode: the builder only reads and answers, without changing files; /research <question> turns it on and asks", arg: true, status: researchStatus, available: () => store.state?.research !== undefined && store.state.features?.research !== false },
	{ name: "/yolo", hint: "Toggle YOLO for this chat: agents run tools without asking for permission", status: yoloStatus },
	{ name: "/model", hint: "Show or set this agent's model; /model <model>, or /model implementer <model> for the builder's implementers", arg: true, complete: modelChoices, twoWords: true, available: (role) => !store.state?.roles[role]?.fixed?.model },
	{ name: "/effort", hint: "Show or set this agent's effort; /effort <level>", arg: true, complete: effortChoices, available: (role) => !store.state?.roles[role]?.fixed?.effort },
	{ name: "/implementer", hint: "Show or set the implementer subagents' model and effort; /implementer <model> [effort]", arg: true, complete: implementerChoices, twoWords: true, available: () => !fixedWhy(primaryRole(), "model") },
	// Below /model so that "/m" still completes to it first.
	{ name: "/multi-commit", aliases: ["/mc"], hint: "Finish loops with a series of atomic commits, one concern each", finish: "multi" },
	{ name: "/pr", hint: "Finish loops by opening a pull request", finish: "pr" },
	// No arg flag: picking /tag leaves no space, so Enter sends it rather than picking "push"; a typed space offers it.
	{ name: "/tag", hint: "Ask the builder to tag the current commit; /tag push also pushes it, /tag [push] <name> names it", complete: tagChoices },
	{ name: "/remote-control", aliases: ["/rc"], hint: "Serve this page to your tailnet for a phone; /rc off stops it", complete: remoteChoices, available: remoteControlAvailable },
];
/** The command a typed word names, by its name or one of its aliases. */
function findCommand(word: string) {
	return COMMANDS.find((cmd) => cmd.name === word || cmd.aliases?.includes(word));
}
/** The app's own command names and aliases, and those of a fork's addCommand commands: an agent command of the same name is not offered. */
const ownCommandNames = () => ownNames(COMMANDS);
/** Repaints a role's composer (command menu, highlight) after its agent commands changed (set by createPanes). */
const commandRefresh: Partial<Record<Role, () => void>> = {};
/** The role's agent commands arrived or were dropped: update its menu and highlight. */
export function commandsChanged(role: Role) {
	commandRefresh[role]?.();
}
// A fork added, replaced or removed a command: every open composer repaints.
onCommandsChange(() => Object.values(commandRefresh).forEach((refresh) => refresh?.()));
/** How each finish mode a command can set is named in its confirmation. */
const FINISH_LABELS: Record<CommandFinish, string> = { multi: "a series of atomic commits", pr: "a pull request" };
/** "/loop"'s current setting, e.g. "now on, 3 rounds"; none when the session has no loop. */
function loopStatus(): string | undefined {
	const rounds = store.state?.rounds;
	if (!hasLoop() || rounds == null) return undefined;
	return `now ${loopMode() ? "on" : "off"}, ${rounds} round${rounds === 1 ? "" : "s"}`;
}
/** "/research"'s current setting. */
function researchStatus(): string | undefined {
	const on = store.state?.research;
	return on === undefined ? undefined : `now ${on ? "on" : "off"}`;
}
/** "/yolo"'s current setting for this chat. */
function yoloStatus(): string | undefined {
	const on = store.state?.yolo;
	return on === undefined ? undefined : `now ${on ? "on" : "off"}`;
}

export interface Turn {
	box: HTMLElement;
	block: HTMLElement | null;
	kind: string | null;
	/** The latest top-level tool run, for grouping consecutive same-name calls. */
	group?: { name: string; first: HTMLDetailsElement; list?: HTMLElement };
	/** The sidebar list of this turn's subagents, created on the first subagent call. */
	agents?: AgentCard;
}

/** Lists a turn's subagents; selecting one shows its transcript in the pane log in place of the main one. */
export interface AgentCard {
	list: HTMLElement;
	count: HTMLElement;
	/** The "Main agent" entry. */
	main: HTMLButtonElement;
	/** The pane log's subagent view: a back bar, then the selected subagent's window. */
	view: HTMLElement;
	title: HTMLElement;
	/** The selected subagent's Stop / Stop & message controls in the window's title bar (shown while its task runs). */
	stop: StopControls;
	selected?: Subagent;
	/** Group headings' lists by name (see setAgentGrouping), in the order they were added. */
	groups?: Map<string, HTMLElement>;
	/** The main transcript's scroll state, restored when going back to it. */
	mainScroll?: { top: number; stick: boolean };
}

/** One subagent call: an inline, collapsible block in the transcript holding the subagent's own transcript. */
export interface Subagent {
	/** Its Agent tool call id (the key in Pane.subagents). */
	id: string;
	/** The block in the transcript, collapsed by default. */
	root: HTMLDetailsElement;
	name: string;
	summary: string;
	status: string;
	/** The id other agents address it by, once its call has reported it. */
	agentId?: string;
	/** Its background task (it was backgrounded, or messaged again), once one is known; `running` until the task ends. */
	task?: { id: string; running: boolean };
	/** The scrollable window inside the block that its transcript streams into. */
	box: HTMLElement;
	/** The text or thinking block being streamed into, reset by anything else placed in the window. */
	block: HTMLElement | null;
	kind: string | null;
	/** Whether the window follows new output (false once the user scrolls up in it). */
	stick: boolean;
	/** Its entry in the turn's sidebar subagent list (nested subagents sit under their parent's). */
	card: AgentCard;
	item: HTMLButtonElement;
	/** The subagent that launched it, for a nested one. */
	parent?: Subagent;
	/** The sidebar group heading its row sits under (top-level only; see setAgentGrouping). */
	group?: string;
	/** Its own context use and model, once a response of its reports them. */
	ctx?: ContextUsage;
	model?: string;
	effort?: Effort;
	/** The pane log's scroll state while this subagent was last shown in place of the main transcript. */
	viewScroll?: { top: number; stick: boolean };
}

export interface Pane {
	role: Role;
	root: HTMLElement;
	log: HTMLElement;
	form: HTMLFormElement;
	input: HTMLTextAreaElement;
	send: HTMLButtonElement;
	/** The model and effort control: a button summarising both that opens a popover (models, each with its efforts). */
	picker: HTMLButtonElement;
	pickerPop: HTMLElement;
	continueLoop: HTMLButtonElement;
	/** Simplifier only: stop the review now and pass what it wrote so far to the builder. */
	handOver: HTMLButtonElement;
	/** Plan usage and its trajectory, in the pane header. */
	usage: HTMLElement;
	research: HTMLElement;
	yolo: HTMLElement;
	/** Progress indicator above the composer, shown while the agent works. */
	busy: HTMLElement;
	/** "Press Ctrl+C again to stop", shown after a first Ctrl+C. */
	stopHint: HTMLElement;
	/** Context budget meter in the composer bar; hidden while unknown. */
	context: HTMLElement;
	/** The main agent's context use, shown in the meter unless a subagent is being viewed. */
	ctx?: ContextUsage;
	/** The subagent whose transcript the log shows; the composer bar shows its model and context. */
	viewing?: Subagent;
	rounds: HTMLInputElement;
	finish: HTMLSelectElement;
	loopToggle: HTMLButtonElement;
	loopSwitch: HTMLInputElement;
	attachments: Attachments;
	stick: boolean;
	/** Shows or hides the floating "jump to latest" button for the log's current scroll; returns the distance from the bottom. */
	syncToBottom: () => number;
	turns: Map<number, Turn>;
	tools: Map<string, ToolData>;
	/** Calls a tool renderer (setToolRenderer) took over, by call id. */
	custom: Map<string, CustomCall>;
	subagents: Map<string, Subagent>;
	/** The subagent each SendMessage call (by its id) went to, for the background task that reports under the call. */
	messaged: Map<string, Subagent>;
	/** The pane's button in the narrow-screen tab bar. */
	tab: HTMLButtonElement;
}

/** The panes made so far, by role id (see syncPanes); a role without a pane has no entry. */
export const panes = {} as Record<Role, Pane>;
/** The pane of the primary role (loop, task title), once the first state has arrived. */
export const primaryPane = (): Pane | undefined => {
	const r = primaryRole();
	return r ? panes[r] : undefined;
};
/** Put the cursor in the primary pane's composer, picking its tab first (narrow screens show one pane). False before it exists. */
export function focusPrimaryPane(): boolean {
	const p = primaryPane();
	if (!p) return false;
	selectTab(p.role);
	autoFocus(p.input);
	return true;
}
/** The panes on show, in order. */
const shownPanes = () => paneRoles().flatMap((r) => (panes[r] ? [panes[r]] : []));
/** Loop as it applies: off when the session doesn't have the feature, whatever the preference says. */
const loopOn = () => loopEnabled() && !store.state?.research;
/** Loop on/off of the session on show (on until its first state arrives). */
const loopMode = () => store.state?.loopEnabled ?? true;

/** State classes on a pane root that other components' styles key off. */

/** A pane's markup. Static (no model output); classes come from the CSS modules. */
const paneHtml = () => `
	<div class="${s.head}">
		<span class="${s.roleDot}" aria-hidden="true"></span>
		<h2 data-q="name"></h2>
		<span class="${s.headBadge}" data-q="research" hidden title="The builder only reads and answers; send /research to go back to building">Research · read-only</span>
		<span class="${s.headBadge}" data-q="yolo" hidden title="Agents in this chat run tools without asking for permission; send /yolo to turn the prompts back on">YOLO · no permission prompts</span>
		<span data-q="usage" hidden></span>
		<span class="${ui.spacer}"></span>
		<button class="${ui.ghost} builder-only" data-q="continueLoop" hidden title="Re-run the step the loop was stopped or failed at, then its remaining steps">Continue loop</button>
		<button class="${ui.ghost}" data-q="handOver" hidden title="Stop the review now and pass what the simplifier wrote so far to the builder">Stop &amp; hand over</button>
	</div>
	<div class="${s.logWrap}">
		<div class="${s.log}" role="log" data-q="log"></div>
		<button type="button" class="${s.toBottom}" data-q="toBottom" aria-label="Scroll to the latest message" title="Scroll to the latest message" hidden></button>
	</div>
	<div class="${s.notifyAsk}" data-q="notifyAsk" role="group" aria-label="Notifications" hidden><span>Notify you when work finishes or needs you?</span><button type="button" class="${ui.primary}" data-q="notifyYes">Notify me</button><button type="button" class="${ui.ghost}" data-q="notifyNo">Not now</button></div>
	<div class="${s.progress}" data-q="busy" role="status" hidden>${ouroborosSvg()}<span class="${s.progressLabels}"><span class="${s.progressLabel}">Working</span></span></div>
	<form class="${c.composer}" data-q="form">
		<div class="${c.stopHint}" data-q="stopHint" role="status" hidden>Press Ctrl+C again to stop</div>
		<ul class="${c.cmdMenu}" role="listbox" aria-label="Commands" data-q="menu" hidden></ul>
		<div class="${c.field}"><div class="${c.mirror}" data-q="mirror" aria-hidden="true"></div><textarea rows="1" aria-label="Message" aria-autocomplete="list" data-q="input"></textarea></div>
		<div class="${c.bar}" data-q="bar">
			<span class="${c.pickerWrap}">
				<button type="button" class="${c.picker}" data-q="picker" aria-haspopup="dialog" aria-expanded="false"></button>
				<div class="${c.pickerPop}" data-q="pickerPop" role="dialog" aria-label="Model and effort" hidden></div>
			</span>
			<span class="${ui.spacer}" data-q="spacer"></span>
			<select class="${c.finish} builder-only" data-q="finish" aria-label="When finished" title="How a finished loop delivers its changes"><button><selectedcontent></selectedcontent></button><option value="multi" title="A series of independent, atomic commits, each with a clearly separated concern">Multi-commit</option><option value="pr">Pull request</option><option value="custom" title="Deliver the changes as your first prompt describes">Custom</option></select>
			<span class="${c.loopWrap} builder-only">
				<button type="button" class="${c.loopToggle}" data-q="loopToggle" aria-pressed="true" aria-haspopup="dialog" aria-expanded="false" title="When on, your message starts a build followed by review rounds with the simplifier. When off, it is a plain message to the builder."></button>
				<div class="${c.loopPop}" data-q="loopPop" role="dialog" aria-label="Loop settings" hidden>
					<label class="${c.loopRow}"><span>Loop</span><input type="checkbox" class="${c.loopSwitch}" data-q="loopSwitch" role="switch"></label>
					<label class="${c.loopRow}" title="Review rounds after the build"><span>Review rounds</span><input type="number" class="${c.rounds}" min="0" max="20" data-q="rounds"></label>
				</div>
			</span>
			<span class="${c.context}" data-q="context" role="meter" tabindex="0" aria-valuemin="0" aria-valuemax="100" hidden><svg viewBox="0 0 16 16" aria-hidden="true"><circle class="${c.contextTrack}" cx="8" cy="8" r="6.5" pathLength="100"/><circle class="${c.contextFill}" cx="8" cy="8" r="6.5" pathLength="100"/></svg><span data-q="contextPct"></span><span class="${c.contextPop}" data-q="contextPop" role="tooltip"></span></span>
			<button type="submit" class="${c.send} ${ui.round} ${ui.primary}" data-q="send" aria-label="Send" title="Send"></button>
			<button type="button" class="${c.stopTurn} ${ui.round} ${ui.primary}" data-q="stopTurn" aria-label="Stop" title="Stop (Ctrl+C twice)"></button>
		</div>
	</form>`;

function setLoop(on: boolean) {
	// The switch belongs to the session; the server confirms with a new state, shown at once meanwhile.
	if (store.state) store.state = { ...store.state, loopEnabled: on };
	send({ type: "setLoop", on });
	renderPanes();
}

/** The pane that has the loop controls wired (the first primary pane). */
let controlsPane: Pane | undefined;

/** Prepares the pane container; panes themselves are made by syncPanes once the first state arrives. */
export function createPanes() {
	$("panes").className = s.panes;
	initCtrlCStop();
}

/**
 * Makes a pane for each role in the session's agents that has none yet, orders them, and marks the primary.
 * Returns the roles whose panes were just made.
 */
/** The role list syncPanes last arranged the panes for. */
let syncedFor: string | undefined;

export function syncPanes(): Role[] {
	const roles = paneRoles();
	const key = roles.join("\n");
	if (key === syncedFor) return [];
	syncedFor = key;
	const made = roles.filter((r) => !panes[r]);
	for (const role of made) createPane(role);
	const primary = roles[0];
	for (const role of roles) {
		const p = panes[role]!;
		p.root.toggleAttribute("data-primary", role === primary);
		$("panes").append(p.root);
	}
	for (const [role, p] of Object.entries(panes)) if (!roles.includes(role)) p.root.hidden = true;
	tabBar.replaceChildren(...roles.map((r) => panes[r]!.tab));
	tabBar.hidden = roles.length < 2;
	$("panes").append(tabBar);
	if (primary) selectTab(activeTab && roles.includes(activeTab) ? activeTab : primary);
	if (primary && !controlsPane) {
		controlsPane = panes[primary];
		initPrimaryControls(controlsPane!);
	}
	return made;
}

/** Narrow screens: a bottom tab bar picks the one pane on show (CSS hides the bar, and shows every pane, when wide). */
const tabBar = el("div", s.tabs);
tabBar.setAttribute("aria-label", "Agents");
tabBar.setAttribute("role", "tablist");
let activeTab: Role | undefined;

function selectTab(role: Role) {
	const tabs = [...tabBar.children];
	const from = activeTab ? tabs.indexOf(panes[activeTab]!.tab) : -1;
	const to = tabs.indexOf(panes[role]!.tab);
	activeTab = role;
	for (const p of Object.values(panes)) {
		p.root.toggleAttribute("data-active", p.role === role);
		p.tab.setAttribute("aria-selected", String(p.role === role));
		if (from !== to) p.root.removeAttribute("data-enter");
	}
	// The indicator slides to the picked tab; the pane comes in from that tab's side (narrow-screen CSS only).
	tabBar.style.setProperty("--tab-n", String(tabs.length || 1));
	tabBar.style.setProperty("--tab-i", String(Math.max(to, 0)));
	tabBar.toggleAttribute("data-secondary", to > 0);
	// Reading offsetWidth also flushes the cleared data-enter, so setting it again restarts the slide on a quick switch back.
	// No slide without a tab bar on show (wide: every pane visible) or in a background tab (it would play on return).
	if (from < 0 || to < 0 || from === to || document.hidden || !tabBar.offsetWidth) return;
	panes[role]!.root.dataset.enter = to > from ? "next" : "prev";
}

/** The roles whose turn was running at the last render (followLoopStage). */
let lastWorking = new Set<Role>();

/**
 * Narrow screens show one pane: when a loop moves to its next stage (the builder hands over to the simplifier, or
 * back), the tab follows the agent whose turn just started. Not while the pane on show holds an unsent draft, nor
 * for the state that follows a session's history (`live` false: a page load, reconnect or session switch), which
 * only notes who is working.
 */
function followLoopStage(working: Role[], live: boolean) {
	const next = live ? stageTab(lastWorking, working, !!store.state?.loop, activeTab) : undefined;
	lastWorking = new Set(working);
	if (!next || !panes[next]) return;
	const shown = activeTab && panes[activeTab];
	if (shown && (shown.input.value.trim() || shown.attachments.count())) return;
	selectTab(next);
}

const EMPTY_TEXT: Record<string, string> = {
	builder: "What should we build?",
	simplifier: "Reviews the builder's work and suggests what to cut. It never edits files.",
};

function createPane(role: Role) {
	{
		const root = el("section", s.pane);
		root.innerHTML = paneHtml();
		root.dataset.role = role;
		// The tab-switch slide (see selectTab) is the root's own animation; descendants' animation events bubble here too.
		// It is cancelled, not ended, when the pane is hidden or the screen widens mid-slide.
		const clearEnter = (ev: Event) => ev.target === root && root.removeAttribute("data-enter");
		root.addEventListener("animationend", clearEnter);
		root.addEventListener("animationcancel", clearEnter);
		$("panes").append(root);
		const q = <T extends Element>(name: string) => root.querySelector(`[data-q="${name}"]`) as T;
		const form = q<HTMLFormElement>("form");
		const input = q<HTMLTextAreaElement>("input");
		const log = q<HTMLElement>("log");
		// A floating button back to the bottom, shown once the user is more than a screenful above it.
		const toBottom = q<HTMLButtonElement>("toBottom");
		const syncToBottom = () => {
			const away = log.scrollHeight - log.scrollTop - log.clientHeight;
			toBottom.hidden = !log.clientHeight || away < log.clientHeight;
			return away;
		};
		const p: Pane = {
			role,
			root,
			log,
			form,
			input,
			send: q("send"),
			picker: q("picker"),
			pickerPop: q("pickerPop"),
			continueLoop: q("continueLoop"),
			handOver: q("handOver"),
			usage: q("usage"),
			research: q("research"),
			yolo: q("yolo"),
			busy: q("busy"),
			stopHint: q("stopHint"),
			context: q("context"),
			rounds: q("rounds"),
			finish: q("finish"),
			loopToggle: q("loopToggle"),
			loopSwitch: q("loopSwitch"),
			attachments: initAttachments(form, input, q("bar"), q("spacer"), root),
			stick: true,
			syncToBottom,
			turns: new Map(),
			tools: new Map(),
			custom: new Map(),
			subagents: new Map(),
			messaged: new Map(),
			tab: el("button", s.tab),
		};
		p.tab.type = "button";
		p.tab.setAttribute("role", "tab");
		p.tab.append(el("span", s.roleDot), el("span", null, roleLabel(role)));
		p.tab.addEventListener("click", () => {
			selectTab(role);
			autoFocus(input, { preventScroll: true });
		});
		panes[role] = p;
		q("name").textContent = cap(role);
		for (const yes of [true, false])
			q(yes ? "notifyYes" : "notifyNo").addEventListener("click", () => {
				answerNotify(yes);
				for (const x of document.querySelectorAll<HTMLElement>('[data-q="notifyAsk"]')) x.hidden = true;
			});
		p.input.title = "Enter to send, Shift+Enter or Option+Enter for a new line";
		if (EMPTY_TEXT[role]) p.log.dataset.empty = EMPTY_TEXT[role];
		p.send.append(icon("send"));
		const stopTurn = q<HTMLButtonElement>("stopTurn");
		stopTurn.append(icon("stop"));
		stopTurn.addEventListener("click", () => send({ type: "stop" }));
		p.handOver.addEventListener("click", () => send({ type: "handOver" }));
		toBottom.append(icon({ d: "M8 3v9.5M3.5 8.5L8 13l4.5-4.5" }));
		toBottom.addEventListener("click", () => {
			p.stick = true;
			p.log.scrollTo({ top: p.log.scrollHeight, behavior: "smooth" });
		});
		// Near the bottom pins the log, except on the way up: a smooth scroll away from the bottom (a message rail
		// jump) passes through that zone first, and must not pin it again for new output to snap back down.
		let lastTop = p.log.scrollTop;
		p.log.addEventListener("scroll", () => {
			const away = syncToBottom();
			const up = p.log.scrollTop < lastTop;
			lastTop = p.log.scrollTop;
			if (!p.log.clientHeight || bannerAlone(role)) return;
			if (away >= 40) p.stick = false;
			else if (!up) p.stick = true;
		});
		// Follow any growth while pinned to the bottom (images loading, details opening, the log shrinking
		// as the composer grows), not just appends and stream frames.
		const resized = new ResizeObserver(() => {
			if (p.stick && !bannerAlone(role)) p.log.scrollTop = p.log.scrollHeight;
			syncToBottom();
		});
		resized.observe(p.log);
		initMessageRail(p.log, {
			agentName: () => roleLabel(role),
			onJump: () => {
				p.stick = false;
			},
		});
		// Each child resizes when anything inside it grows, so watching direct children covers nested changes.
		new MutationObserver((records) => {
			for (const r of records) for (const n of r.addedNodes) if (n instanceof Element) resized.observe(n);
			paneLogChanged(role);
			paneCutoffChanged(role);
		}).observe(p.log, { childList: true });
		registerPaneLog(role, p);
		registerCutoffPane(role, { log: p.log, anchor: (id) => p.custom.get(id)?.node ?? p.tools.get(id)?.row });
		initSubagentReturn(p);

		/** Sends text as an ordinary message, unparsed: with the attachments already taken, else taking them now. */
		const sendOrdinary = async (text: string, shown?: Shown) => {
			if (!text && !p.attachments.count() && !shown) return;
			if (p.send.disabled) {
				shown?.upload?.cancel();
				p.input.value ||= text;
				return void flash("Can't send right now.");
			}
			p.input.value = "";
			try {
				shown ??= await takeShown(p, text);
			} catch (e) {
				p.input.value ||= text;
				return flash(e instanceof Error ? e.message : String(e));
			}
			routeMessage(p, text, shown);
		};
		p.form.addEventListener("submit", async (ev) => {
			ev.preventDefault();
			// Ask once, in the main agent's pane only, not in every pane at the same time.
			const ask = shouldOfferNotify() && primaryPane()?.root.querySelector<HTMLElement>('[data-q="notifyAsk"]');
			if (ask) ask.hidden = false;
			const text = p.input.value.trim();
			// A command a fork defined (addCommand) comes first: it replaces a built-in of the same name, and one that is
			// unavailable here sends the text as an ordinary message, built-in or not.
			const word = text.split(/\s/, 1)[0]!;
			const resolved = resolveCommand(COMMANDS, word, role);
			if (resolved?.kind === "custom") {
				if (!resolved.available) return sendOrdinary(text);
				const custom = resolved.command;
				p.input.value = "";
				// A failed take is forgotten, so a later send (say without the attachments) doesn't fail with it.
				let taken: Promise<Shown> | undefined;
				// Set once the command sends: a bubble for attachments it took but never sent is dropped when it returns.
				let sentTaken = false;
				const takeAttachments = () =>
					(taken ??= takeShown(p, text).catch((e: unknown) => {
						taken = undefined;
						throw e;
					})).then((t) => t.att);
				const failed = (e: unknown) => {
					console.error(`Command ${word} failed`, e);
					p.input.value ||= text;
					flash(e instanceof Error ? e.message : String(e));
				};
				const ctx: CommandContext = {
					role,
					text,
					command: word,
					args: text.slice(word.length).trim(),
					attachmentCount: p.attachments.count(),
					takeAttachments,
					send: (msg) => {
						if (p.send.disabled) {
							p.input.value ||= text;
							flash("Can't send right now.");
							return false;
						}
						sentTaken ||= !!taken;
						(taken ?? Promise.resolve({ att: {} })).then((t) => routeMessage(p, msg, t)).catch(failed);
						return true;
					},
					restore: (t = text) => void (p.input.value ||= t),
				};
				try {
					if ((await custom.run(ctx)) === false) {
						sentTaken ||= !!taken;
						await sendOrdinary(text, await taken);
					}
				} catch (e) {
					failed(e);
				} finally {
					if (!sentTaken) taken?.then((t) => t.upload?.cancel(), () => {});
				}
				return;
			}
			// "/exit": close this session, as the sidebar's "Close session" does.
			if (text === "/exit") {
				p.input.value = "";
				return closeCurrentSession();
			}
			// "/new": open a new session in this folder; "/fork": continue this conversation in a new session, leaving
			// this one as it is. "/new <prompt>" or "/fork <prompt>" sends the prompt as its first message.
			const newCmd = /^\/(new|fork)(?:\s+([\s\S]*))?$/.exec(text);
			if (newCmd) {
				if (!isOnline()) return;
				p.input.value = "";
				const prompt = newCmd[2]?.trim();
				// The prompt goes as a loop task when the Loop switch is on, as a message typed here would; research mode
				// is this session's (a fork inherits it, and the server then runs the prompt as a plain chat).
				const loop = loopEnabled();
				if (newCmd[1] === "new") return newSessionHere(prompt, loop);
				dropPendingDraft();
				return send({ type: "forkSession", ...(prompt && { prompt, loop }) });
			}
			// "/continue": pick up this agent's chat turn that was stopped, failed or cut off (RoleState.canContinue). In the
			// primary, a stopped or failed loop is picked up with Continue loop instead.
			if (/^\/continue(\s|$)/.test(text)) {
				if (text !== "/continue") return flash("Usage: /continue");
				const r = store.state?.roles[role];
				if (role === primaryRole() && hasLoop() && store.state?.canContinueLoop) return flash("Press Continue loop to pick up the stopped or failed loop.");
				if (!r?.canContinue) return flash("There is no stopped or failed turn to continue.");
				if (!isOnline()) return;
				if (r.turn != null || store.state?.loop) return flash("Wait for the current turn to finish.");
				p.input.value = "";
				return send({ type: "continueTurn", role });
			}
			// "/open <folder>": a new session in a folder relative to this one's, inside the workspace root. Without a
			// root the command is not offered, and the text goes as a message like any other.
			const openCmd = hasWorkspace() && /^\/open(?:\s+(\S+))?$/.exec(text);
			if (openCmd) {
				if (!isOnline()) return;
				const err = openTyped(openCmd[1]);
				if (err) return flash(err);
				p.input.value = "";
				return;
			}
			// "/close [folder]": close this chat's folder (or the open folder named), as the folder heading's "Close
			// folder" does. Without a root the command is not offered, and the text goes as a message like any other.
			const closeCmd = hasWorkspace() && /^\/close(?:\s+(\S+))?$/.exec(text);
			if (closeCmd) {
				if (!isOnline()) return;
				const err = closeTyped(closeCmd[1]);
				if (err) return flash(err);
				p.input.value = "";
				return;
			}
			// "/loop": toggle the Loop switch; "/loop <n>": turn it on with n review rounds (0-20).
			const loopCmd = /^\/loop(?:\s+(\S+))?$/.exec(text);
			if (loopCmd && role === primaryRole()) {
				if (!hasLoop()) return flash("This session has no loop.");
				if (!isOnline()) return;
				if (loopCmd[1] === undefined) {
					p.input.value = "";
					setLoop(!loopMode());
					return flash(`Loop ${loopMode() ? "on" : "off"}.`);
				}
				const rounds = Number(loopCmd[1]);
				if (!isValidRounds(rounds)) return flash("Usage: /loop <rounds 0-20>");
				p.input.value = "";
				send({ type: "setRounds", rounds });
				if (!loopMode()) setLoop(true);
				return flash(`Loop on with ${rounds} review round${rounds === 1 ? "" : "s"}.`);
			}
			// "/mc" (or "/multi-commit"), "/pr": how finished loops deliver their changes, as the finish selector sets.
			const finish = findCommand(text)?.finish;
			if (finish && role === primaryRole()) {
				if (!hasLoop()) return flash("This session has no loop.");
				if (!isOnline()) return;
				p.input.value = "";
				send({ type: "setFinish", finish });
				return flash(`Loops finish with: ${FINISH_LABELS[finish]}.`);
			}
			// /review, /loop-review, /super-loop and /ship run on the primary's work in a loop-capable session: flashes why not (silent offline).
			// /review may also be sent while the builder's chat turn runs (every other role idle), or while a loop runs: the
			// reviewer starts at once (beside a chat turn or the loop's build step), or the prompt is added to the loop's
			// reviewer instructions. The server decides what is allowed and answers a refusal with an error.
			const loopCommandReady = (name: string): boolean => {
				let why: string | undefined;
				if (role !== primaryRole()) why = `${name} works in the ${primaryRole()}'s composer only.`;
				else if (store.state?.research) why = "Research mode is on: send /research to turn it off first.";
				else if (!hasLoop()) why = "This session has no loop.";
				else if (!isOnline()) return false;
				else if (store.state?.busy && !(name === "/review" && (store.state.loop || Object.entries(store.state.roles).every(([r, i]) => (r === role ? i?.turn != null : i?.turn == null))))) why = "Wait for the current turn to finish.";
				if (why) flash(why);
				return !why;
			};
			const reviewCmd = /^\/review(?:\s+([\s\S]*))?$/.exec(text);
			if (reviewCmd) {
				if (!loopCommandReady("/review")) return;
				if (store.state?.rounds === 0) return flash("Review rounds is set to 0; raise it before running /review.");
				p.input.value = "";
				const focus = reviewCmd[1]?.trim();
				return send(focus ? { type: "loop", review: focus } : { type: "loop" });
			}
			// "/super-loop [n] <prompt>": the whole loop, delivery included, up to n times, whatever the Loop switch says.
			// "/loop-review [n] [prompt]": /review and its delivery, up to n times; the prompt is for the reviewer.
			const repeat = parseRepeatCommand(text);
			if (repeat) {
				const { name, passes, prompt } = repeat;
				if (!loopCommandReady(name)) return;
				if (name === "/loop-review") {
					if (!isValidPasses(passes)) return flash("Usage: /loop-review [passes 1-20] [prompt]");
					if (store.state?.rounds === 0) return flash("Review rounds is set to 0; raise it before running /loop-review.");
					p.input.value = "";
					return send({ type: "loop", review: prompt, passes });
				}
				if (!isValidPasses(passes) || (!prompt && !p.attachments.count())) return flash("Usage: /super-loop [passes 1-20] <prompt>");
				if (p.send.disabled) return;
				p.input.value = "";
				let shown: Shown;
				try {
					shown = await takeShown(p, text);
				} catch (e) {
					p.input.value ||= text;
					return flash(e instanceof Error ? e.message : String(e));
				}
				pinLog(p);
				return sendShown(shown, { type: "loop", task: prompt, passes, ...shown.att });
			}
			// "/ship": the delivery stage a finished loop ends with, on demand.
			if (/^\/ship(\s|$)/.test(text)) {
				if (text !== "/ship") return flash("Usage: /ship");
				if (!loopCommandReady("/ship")) return;
				p.input.value = "";
				return send({ type: "ship" });
			}
			// "/research": toggle research mode; "/research <question>" turns it on and asks.
			const researchCmd = /^\/research(?:\s+([\s\S]*))?$/.exec(text);
			if (researchCmd) {
				if (store.state?.features?.research === false) return flash("Research mode is off for this session.");
				if (role !== primaryRole()) return flash(`/research works in the ${primaryRole()}'s composer only.`);
				const on = store.state?.research;
				if (on === undefined) return flash("This model's backend has no research mode.");
				if (!isOnline()) return;
				if (store.state?.roles[role]?.turn != null || store.state?.loop) return flash("Wait for the current turn to finish.");
				const question = researchCmd[1]?.trim() ?? "";
				if (!question) {
					p.input.value = "";
					return send({ type: "setResearch", on: !on });
				}
				if (p.send.disabled) return;
				p.input.value = "";
				let shown: Shown;
				try {
					shown = await takeShown(p, text);
				} catch (e) {
					p.input.value ||= text;
					return flash(e instanceof Error ? e.message : String(e));
				}
				// One message, so the server turns research on before the question runs, or refuses both: never a
				// question on a builder that can change files. Always flagged, in case another tab turned research off.
				pinLog(p);
				return sendShown(shown, { type: "chat", role, text: question, ...shown.att, research: true });
			}
			// "/rename <name>": set this chat's name (its sidebar title); "/rename": show it.
			const renameCmd = /^\/rename(?:\s+([\s\S]*))?$/.exec(text);
			if (renameCmd) {
				const name = normalizeSessionTitle(renameCmd[1] ?? "");
				if (!name) {
					if (!store.state) return;
					const cur = store.state.title;
					p.input.value = "";
					return flash(cur ? `This chat is named “${cur}”.` : "This chat has no name yet.");
				}
				if (!isOnline()) return;
				p.input.value = "";
				send({ type: "rename", title: name });
				return flash(`Renamed to “${name}”.`);
			}
			// "/yolo": toggle permission prompts for this chat only; any argument is a typo, not a setting.
			const yoloCmd = /^\/yolo(?:\s+([\s\S]*))?$/.exec(text);
			if (yoloCmd) {
				if (yoloCmd[1]?.trim()) return flash("Usage: /yolo");
				if (!store.state) return;
				if (!isOnline()) return;
				const on = !store.state.yolo;
				// Turning it off is the safe direction; only turning it on asks.
				if (on) {
					const target = sessionId;
					const ok = await confirmDialog({ title: "Turn on YOLO for this chat?", body: "Its agents will run any tool, including shell commands and file changes, without asking.", confirmLabel: "Turn on" });
					// The page may have switched to another chat while the dialog was open: never turn YOLO on there.
					if (!ok || !isOnline() || sessionId !== target) return;
				}
				p.input.value = "";
				// The drafts module saved "/yolo" on submit, before the dialog's await: clear it, or a reload restores it.
				p.input.dispatchEvent(new Event("input", { bubbles: true }));
				return send({ type: "setYolo", on });
			}
			// "/model implementer": show the builder's implementer model; "/model implementer <model>": set it.
			const implModel = /^\/model\s+implementer(?:\s+(\S+))?$/i.exec(text);
			if (implModel) {
				const implFixed = fixedWhy(primaryRole(), "model");
				if (implFixed) return flash(implFixed);
				const cur = store.state?.implementer;
				if (role !== primaryRole() || !cur) return flash(`/model implementer works in the ${primaryRole()}'s composer when it has implementers.`);
				const want = implModel[1]?.toLowerCase();
				if (want === undefined) {
					p.input.value = "";
					return flash(`Implementer model: ${implementerModelLabel(cur.model)} (${cur.model}).`);
				}
				if (!isValidImplementerModel(want)) return flash(`Usage: /model implementer <${IMPLEMENTER_MODELS.map((m) => m.id).join("|")}|claude-…>`);
				if (!isOnline()) return;
				p.input.value = "";
				if (want !== cur.model) send({ type: "setImplementer", model: want });
				return;
			}
			// "/model": show this agent's model; "/model <spec>": switch to it (a kind:id spec, or a bare id the server resolves).
			const modelCmd = /^\/model(?:\s+(\S+))?$/.exec(text);
			if (modelCmd) {
				const r = store.state?.roles[role];
				if (!r) return;
				const modelFixed = fixedWhy(role, "model");
				if (modelFixed) return flash(modelFixed);
				const want = modelCmd[1];
				if (want === undefined) {
					p.input.value = "";
					return flash(`Model: ${modelLabel(r.spec)} (${r.spec}).`);
				}
				if (!isOnline()) return;
				p.input.value = "";
				if (want !== r.spec) send({ type: "setModel", role, spec: want });
				return;
			}
			// "/effort": show this agent's effort; "/effort <level>": set it (agy: switch to the sibling model id).
			const effortCmd = /^\/effort(?:\s+(\S+))?$/.exec(text);
			if (effortCmd) {
				const r = store.state?.roles[role];
				if (!r) return;
				const effortFixed = fixedWhy(role, "effort");
				if (effortFixed) return flash(effortFixed);
				const offered = roleEfforts(r);
				if (!offered.length) return flash(`${modelLabel(r.spec)} has no effort setting.`);
				const want = effortCmd[1]?.toLowerCase();
				if (want === undefined) {
					p.input.value = "";
					return flash(`Effort: ${r.effort ?? "default"} (${offered.join(", ")}).`);
				}
				const effort = offered.find((e) => e === want);
				if (!effort) return flash(`Usage: /effort <${offered.join("|")}>`);
				if (!isOnline()) return;
				p.input.value = "";
				return sendEffort(role, r.spec, effort, r.spec);
			}
			// "/implementer": show the builder's implementer subagents' setting; "/implementer <model> [effort]" or
			// "/implementer <effort>": set it.
			const implCmd = /^\/implementer(?:\s+(\S+))?(?:\s+(\S+))?$/.exec(text);
			if (implCmd) {
				const implFixed = fixedWhy(primaryRole(), "model");
				if (implFixed) return flash(implFixed);
				const cur = store.state?.implementer;
				if (role !== primaryRole() || !cur) return flash(`/implementer works in the ${primaryRole()}'s composer when it has implementers.`);
				const [a, b] = [implCmd[1]?.toLowerCase(), implCmd[2]?.toLowerCase()];
				if (a === undefined) {
					p.input.value = "";
					return flash(`Implementers: ${implementerLabel(cur)}.`);
				}
				// One word that is an effort sets the effort; otherwise the first word must be a model.
				const effortOnly = b === undefined ? asEffort(a) : undefined;
				const model = !effortOnly && isValidImplementerModel(a) ? a : undefined;
				const effort = effortOnly ?? asEffort(b);
				if (!effortOnly && (!model || (b !== undefined && !effort))) return flash(`Usage: /implementer <${IMPLEMENTER_MODELS.map((m) => m.id).join("|")}> [${EFFORTS.join("|")}]`);
				const change = { ...(model && model !== cur.model && { model }), ...(effort && effort !== cur.effort && { effort }) };
				if (Object.keys(change).length && !isOnline()) return;
				p.input.value = "";
				if (!Object.keys(change).length) return flash(`Implementers: ${implementerLabel(cur)}.`);
				return send({ type: "setImplementer", ...change });
			}
			// "/tag [push] [name]": ask the builder to tag HEAD (and push the tag); the server expands it into the
			// instructions. Always a plain chat turn, never a loop task or a steer.
			if (/^\/tag(?:\s|$)/.test(text)) {
				// The other roles run read-only, so they can't tag.
				if (role !== primaryRole()) return flash(`/tag works in the ${primaryRole()}'s composer only.`);
				if (!isOnline()) return;
				if (store.state?.roles[role]?.turn != null || store.state?.loop) return flash("Wait for the current turn to finish.");
				if (p.attachments.count()) return flash("Send /tag without attachments.");
				p.input.value = "";
				pinLog(p);
				return send({ type: "chat", role, text });
			}
			// Unavailable (a hosted server), "/rc" is sent as an ordinary message, like any unknown command.
			const rc = remoteControlAvailable() ? parseRemoteCommand(text) : undefined;
			if (rc) {
				const { arg } = rc;
				if (arg !== "" && arg !== "on" && arg !== "off") return flash("Usage: /rc [off]");
				if (!isOnline()) return;
				const off = arg === "off";
				// Opened through the proxy, turning it off drops this page's own connection.
				if (off && location.protocol === "https:") {
					const ok = await confirmDialog({ title: "Turn off remote control?", body: "This page is open through it, so it will disconnect.", confirmLabel: "Turn off" });
					if (!ok || !isOnline()) return;
				}
				p.input.value = "";
				p.input.dispatchEvent(new Event("input", { bubbles: true }));
				pinLog(p);
				return off ? disableRemoteControl(p.log, text) : enableRemoteControl(p.log, text);
			}
			if (text === "/restart" && store.restartable) {
				if (!isOnline()) return;
				if (store.busySessions || store.state?.busy) {
					const ok = await confirmDialog({ title: "Restart the server?", body: "Agents are working; restarting stops them.", confirmLabel: "Restart" });
					// The connection may have dropped while the dialog was open.
					if (!ok || !isOnline()) return;
				}
				p.input.value = "";
				// The drafts module saved "/restart" on submit, before the dialog's await: clear it, or the reloaded page restores it.
				p.input.dispatchEvent(new Event("input", { bubbles: true }));
				pinLog(p);
				return restartHarness(p.log, text);
			}
			// "/btw question": a side chat; never sent to the agent or as a steer. Attachments stay in the composer.
			const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(text);
			if (btw) {
				const off = store.state?.roles[role]?.sideChatOff;
				if (off) return flash(off.reason ?? "The side chat is off right now.");
				if (!isOnline()) return;
				p.input.value = "";
				pinLog(p);
				return askBtw(role, btw[1]?.trim() ?? "", p);
			}
			// "/after /tag [push] [name]": tags once the work ends (the server checks the rest of it). Checked before the
			// attachments are taken, so they're never lost to a refusal.
			if (/^\/after\s+\/tag(?:\s|$)/.test(text)) {
				if (role !== primaryRole()) return flash(`/tag works in the ${primaryRole()}'s composer only.`);
				if (p.attachments.count()) return flash("Send /tag without attachments.");
			}
			if ((!text && !p.attachments.count()) || p.send.disabled) return;
			p.input.value = "";
			let shown: Shown;
			try {
				shown = await takeShown(p, text);
			} catch (e) {
				p.input.value ||= text;
				return flash(e instanceof Error ? e.message : String(e));
			}
			const att = shown.att;
			// "/after message": waits for the loop (or the running turn) to end, then goes as a turn of its own.
			// "/q message" (or "/question"): a plain chat turn even when Loop is on; a steer while the role is working.
			const cmd = /^\/(after|q|question)(?:\s+([\s\S]*))?$/.exec(text);
			if (cmd) {
				const body = cmd[2]?.trim() ?? "";
				if (!body && !att.images && !att.files) {
					p.input.value = text;
					return flash(`Type a message after /${cmd[1]}.`);
				}
				if (cmd[1] !== "after") return routeMessage(p, body, shown, true);
				pinLog(p);
				return sendShown(shown, { type: "after", role, text: body, ...att });
			}
			// Already checked before taking the attachments, so they're never lost to a late refusal.
			routeMessage(p, text, shown);
		});
		const syncHighlight = initCommandHighlight(role, input, q("mirror"));
		const menuList = q<HTMLUListElement>("menu");
		const menu = initCommandMenu(p, menuList, syncHighlight);
		p.input.addEventListener("keydown", (ev) => {
			if (menu(ev)) return;
			if (ev.key !== "Enter" || ev.shiftKey || ev.isComposing) return;
			ev.preventDefault();
			if (ev.altKey) {
				// Option/Alt+Enter: a new line (browsers don't insert one for it themselves).
				p.input.setRangeText("\n", p.input.selectionStart, p.input.selectionEnd, "end");
				p.input.dispatchEvent(new Event("input", { bubbles: true }));
			} else p.form.requestSubmit();
		});
		const showPaneModels = initPicker(p);
		p.picker.addEventListener("click", () => {
			if (!p.pickerPop.hidden) return closePicker(p);
			p.pickerPop.hidden = false;
			p.picker.setAttribute("aria-expanded", "true");
			sizeRooms(p, menuList);
			showPaneModels();
		});
		bindPopoverDismiss(p.picker, p.pickerPop);
		// The pane shrinks when the iPhone keyboard opens (keyboard.ts), and the composer grows with its text.
		const roomWatch = new ResizeObserver(() => sizeRooms(p, menuList));
		roomWatch.observe(p.root);
		roomWatch.observe(p.form);
	}
}

/** Fills a composer button with an icon and a text label, and drops the label (keeping the icon) whenever it would be cut off. */
function iconLabel(btn: HTMLElement, name: IconName, text: string) {
	btn.append(icon(name), el("span", null, text));
	const check = () => {
		// Measure with the label shown; the observer runs before paint, so this never flickers.
		btn.classList.remove(c.iconOnly);
		if (btn.scrollWidth > btn.clientWidth + 1) btn.classList.add(c.iconOnly);
	};
	const ro = new ResizeObserver(check);
	// The wrap shrinks as the bar narrows; the spacer grows when a sibling frees up room.
	ro.observe(btn.parentElement!);
	ro.observe(btn.closest("form")!.querySelector('[data-q="spacer"]')!);
}

/** Wires the primary pane's loop and finish controls. */
function initPrimaryControls(b: Pane) {
	iconLabel(b.loopToggle, "loop", "Loop");
	const loopPop = b.root.querySelector<HTMLElement>('[data-q="loopPop"]')!;
	bindPopoverDismiss(b.loopToggle, loopPop);
	// Off: a click turns the loop on and shows its settings. On: a click opens the settings; a second click turns it off.
	b.loopToggle.addEventListener("click", () => {
		if (!loopMode()) setLoop(true);
		else if (!loopPop.hidden) {
			setLoop(false);
			return closePopover(b.loopToggle, loopPop);
		}
		loopPop.hidden = false;
		b.loopToggle.setAttribute("aria-expanded", "true");
		autoFocus(b.rounds);
	});
	b.loopSwitch.addEventListener("change", () => setLoop(b.loopSwitch.checked));
	const continueLoop = b.continueLoop;
	continueLoop.addEventListener("click", () => send({ type: "continueLoop" }));
	b.rounds.addEventListener("change", () => {
		const rounds = Number(b.rounds.value);
		send({ type: "setRounds", rounds });
	});
	b.finish.addEventListener("change", () => {
		const finish = b.finish.value as Finish;
		send({ type: "setFinish", finish });
	});
}

/**
 * Once a finished subagent's window has been read to the end, return to the main transcript: when the user
 * scrolls (wheel, touch, keys or scrollbar) to the bottom of a completed or failed subagent's window, collapse
 * it and keep its header in view. Programmatic scrolls (following output, opening the block) never trigger it,
 * and neither does a window that fits without scrolling.
 */
function initSubagentReturn(p: Pane) {
	let intentAt = 0;
	const intent = () => {
		intentAt = performance.now();
	};
	for (const type of ["wheel", "touchmove", "keydown", "pointerdown"]) p.log.addEventListener(type, intent, { capture: true, passive: true });
	const wasAtBottom = new WeakMap<Element, boolean>();
	// Scroll events don't bubble, so catch the subagent windows' scrolls on the way down.
	p.log.addEventListener(
		"scroll",
		(ev) => {
			const box = ev.target as HTMLElement;
			if (box === p.log) return;
			const sub = [...p.subagents.values()].find((x) => x.box === box);
			if (!sub) return;
			const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
			const before = wasAtBottom.get(box) ?? true;
			wasAtBottom.set(box, atBottom);
			if (!atBottom || before || sub.status === "running" || !sub.root.open) return;
			if (performance.now() - intentAt > 1000) return;
			sub.root.open = false;
			sub.root.scrollIntoView({ block: "nearest" });
		},
		{ capture: true },
	);
}

const STOP_WINDOW_MS = 2000;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * Whether Ctrl+C may be a Copy: text selected in the focused text field (one without selection support, such as a
 * number input, counts, as its value may be selected), or, focus being elsewhere, on the page.
 */
function hasSelection(focused: Element | null): boolean {
	if (focused instanceof HTMLTextAreaElement || (focused instanceof HTMLInputElement && !NO_TEXT.test(focused.type)))
		return focused.selectionStart === null || focused.selectionStart !== focused.selectionEnd;
	return !!window.getSelection()?.toString();
}

/** The pane that last held focus, to pick between several stoppable ones when focus is elsewhere. */
let lastPane: Pane | undefined;

/** A first Ctrl+C waiting for its second: the pane and session it was pressed in. */
let stopArmed: { pane: Pane; session: string | undefined; timer: ReturnType<typeof setTimeout> } | undefined;

function disarmStop() {
	if (!stopArmed) return;
	clearTimeout(stopArmed.timer);
	stopArmed.pane.stopHint.hidden = true;
	stopArmed = undefined;
}

/**
 * Ctrl+C twice to stop: with an agent working, a first Ctrl+C (focus in its pane, or outside every pane) shows
 * a hint by the composer and a second one within two seconds stops it. Off the Mac, where Ctrl+C is also Copy, it
 * copies instead while text is selected. Ignored while a modal dialog is open.
 */
function initCtrlCStop() {
	document.addEventListener("focusin", (ev) => {
		const pane = shownPanes().find((x) => x.root.contains(ev.target as Node));
		if (pane) lastPane = pane;
	});
	document.addEventListener("keydown", (ev) => {
		if (!ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
		// ev.key follows the layout (AZERTY, Dvorak); off Latin layouts (Cyrillic, Greek) fall back to the physical key.
		const key = ev.key ?? "";
		if (key.toLowerCase() !== "c" && (/^[a-z]$/i.test(key) || ev.code !== "KeyC")) return;
		if (ev.defaultPrevented || ev.isComposing || document.querySelector("dialog[open]")) return;
		const focused = document.activeElement;
		if (!IS_MAC && hasSelection(focused)) return disarmStop();
		let pane = shownPanes().find((x) => x.root.contains(focused));
		// Focus outside every pane (the sidebar, a link, nothing at all): a stoppable pane on show, preferring the
		// one last used. Text fields elsewhere keep their own Ctrl+C.
		if (!pane && !isTextEntry(focused)) {
			const stoppable = shownPanes().filter((x) => x.root.classList.contains("can-stop") && x.root.offsetParent);
			pane = stopPane(stoppable, lastPane, (x) => x.root.classList.contains(s.isBusy));
		}
		if (!pane?.root.classList.contains("can-stop")) return disarmStop();
		ev.preventDefault();
		// A held key repeats: only a second, separate press stops.
		if (ev.repeat) return;
		if (stopArmed?.pane === pane && stopArmed.session === sessionId) {
			disarmStop();
			send({ type: "stop" });
			return;
		}
		disarmStop();
		pane.stopHint.hidden = false;
		stopArmed = { pane, session: sessionId, timer: setTimeout(disarmStop, STOP_WINDOW_MS) };
	});
}

/** A leading known command, e.g. "/btw" in "/btw why?": the part the composer highlights. */
function commandPrefix(role: Role, text: string): string {
	const word = text.split(/\s/, 1)[0]!;
	const resolved = resolveCommand(COMMANDS, word, role);
	if (resolved) return resolved.available ? word : "";
	return isAgentCommand(roleCommands(role), word, ownCommandNames()) ? word : "";
}

/** Paints the textarea's text in a mirror behind it, with a leading command highlighted. Catches every
 * write to `value` too (drafts, Resend, btw), not just typing. */
function initCommandHighlight(role: Role, input: HTMLTextAreaElement, mirror: HTMLElement): () => void {
	const sync = () => {
		const v = input.value;
		const cmd = commandPrefix(role, v);
		input.classList.toggle(c.hasCmd!, !!cmd);
		if (!cmd) return mirror.replaceChildren();
		// A trailing newline needs a character after it or the mirror is a line short.
		mirror.replaceChildren(el("mark", c.cmdMark, cmd), `${v.slice(cmd.length)}\u200b`);
		mirror.scrollTop = input.scrollTop;
	};
	const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!;
	Object.defineProperty(input, "value", {
		...desc,
		set(v: string) {
			desc.set!.call(input, v);
			sync();
		},
	});
	input.addEventListener("input", sync);
	input.addEventListener("scroll", () => (mirror.scrollTop = input.scrollTop));
	return sync;
}

/** The menu row an event landed in. Older WebKit can target a touch at the Text node inside a row's span. */
function targetRow(t: EventTarget | null): Element | null {
	return (t instanceof Element ? t : t instanceof Node ? t.parentElement : null)?.closest("li") ?? null;
}

/**
 * The pane clips the composer's popovers, so caps the open ones (the command menu, the model picker) to the room
 * above them, less an 8px margin: sets --room, which their max-height reads.
 */
function sizeRooms(p: Pane, menu: HTMLElement) {
	const top = p.root.getBoundingClientRect().top + 8;
	// the menu opens 6px above the composer
	if (!menu.hidden) menu.style.setProperty("--room", `${Math.max(0, p.form.getBoundingClientRect().top - 6 - top)}px`);
	if (!p.pickerPop.hidden) p.pickerPop.style.setProperty("--room", `${Math.max(0, p.pickerPop.getBoundingClientRect().bottom - top)}px`);
}

const caretAtEnd = (input: HTMLTextAreaElement) => input.selectionStart === input.value.length && input.selectionEnd === input.value.length;

/** Wires the slash-command menu; returns a keydown handler that reports whether it consumed the key. */
function initCommandMenu(p: Pane, list: HTMLUListElement, syncHighlight: () => void): (ev: KeyboardEvent) => boolean {
	let matches: { name: string; hint: string; value: string }[] = [];
	let active = 0;
	// The menu lists the folders of a `path` command.
	let pathMenu = false;
	const close = () => {
		list.hidden = true;
		matches = [];
	};
	const pick = (i: number, suffix = "") => {
		const cmd = matches[i];
		if (!cmd) return;
		p.input.value = cmd.value + suffix;
		if (document.activeElement !== p.input) p.input.focus({ preventScroll: true });
		// As if typed: the draft is saved, and update() offers what comes next, e.g. the models after "/model ".
		p.input.dispatchEvent(new Event("input", { bubbles: true }));
	};
	const rowIndex = (li: Element | null | undefined) => (li?.parentElement === list ? [...list.children].indexOf(li) : -1);
	// When the list last scrolled under a finger (or momentum); scrolls select() makes itself don't count.
	let scrolledAt = -Infinity;
	let ownScrollTop = 0;
	list.addEventListener("scroll", () => list.scrollTop !== ownScrollTop && (scrolledAt = performance.now()), { passive: true });
	const select = (i: number, scroll: boolean) => {
		active = i;
		for (const [j, li] of [...list.children].entries()) li.setAttribute("aria-selected", String(j === i));
		if (scroll) list.children[i]?.scrollIntoView({ block: "nearest" });
		ownScrollTop = list.scrollTop;
	};
	// A press on the menu keeps it open even if the textarea blurs before the click lands. Every press
	// resets it, and a press that never becomes a click (long press, drag away) clears it once released.
	let pressing = false;
	let releaseTimer: ReturnType<typeof setTimeout> | undefined;
	const release = () => {
		clearTimeout(releaseTimer);
		pressing = false;
		// A press that turned into a scroll or a drag away: close as the blur would have.
		if (document.activeElement !== p.input) close();
	};
	document.addEventListener(
		"pointerdown",
		(e) => {
			clearTimeout(releaseTimer);
			pressing = e.button === 0 && list.contains(e.target as Node);
		},
		true,
	);
	// Runs after any click the release produces, which cancels it.
	document.addEventListener("pointerup", () => pressing && (releaseTimer = setTimeout(release)));
	list.addEventListener("pointercancel", release);
	// Mouse: keep the textarea focused.
	list.addEventListener("mousedown", (e) => e.preventDefault());
	// A click or tap on a row picks it; one between rows just returns to typing.
	const activate = (li: Element | null | undefined) => {
		clearTimeout(releaseTimer);
		pressing = false;
		const i = rowIndex(li);
		if (i >= 0) pick(i);
		else p.input.focus({ preventScroll: true });
	};
	// Set when touchend turns a touch down: the browser's own tap slop may still make a click of it.
	let ignoreClickUntil = 0;
	// Mouse, trackpad and assistive-technology activation.
	list.addEventListener("click", (e) => {
		if (performance.now() < ignoreClickUntil && (e as PointerEvent).pointerType !== "mouse") return;
		activate(targetRow(e.target));
	});

	// Touch: a tap is handled on touchend, whose preventDefault keeps iOS Safari from blurring the textarea
	// (and bouncing the keyboard) and suppresses the emulated mouse events and click. A finger that moved,
	// or a list that scrolled or was still scrolling (a touch that stops momentum stops it at once, so
	// scrollTop alone can't tell), is a scroll, not a pick.
	let tap: { id: number; x: number; y: number; scrollTop: number; li: Element | null } | undefined;
	const tapTouch = (e: TouchEvent) => [...e.changedTouches].find((t) => t.identifier === tap?.id);
	const moved = (t: Touch) => !tap || Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 10 || list.scrollTop !== tap.scrollTop;
	list.addEventListener(
		"touchstart",
		(e) => {
			const t = e.touches.length === 1 && performance.now() - scrolledAt > 100 ? e.changedTouches[0] : undefined;
			tap = t && { id: t.identifier, x: t.clientX, y: t.clientY, scrollTop: list.scrollTop, li: targetRow(e.target) };
		},
		{ passive: true },
	);
	list.addEventListener(
		"touchmove",
		(e) => {
			const t = tapTouch(e);
			if (t && moved(t)) tap = undefined;
		},
		{ passive: true },
	);
	list.addEventListener("touchcancel", () => {
		tap = undefined;
		release();
	});
	list.addEventListener(
		"touchend",
		(e) => {
			const t = tapTouch(e);
			const li = tap?.li;
			const isTap = t && !moved(t);
			tap = undefined;
			if (!isTap) {
				ignoreClickUntil = performance.now() + 500;
				return release();
			}
			e.preventDefault();
			activate(li);
		},
		{ passive: false },
	);
	// The row under the mouse is the selected one, so Enter never picks a different row than it shows.
	list.addEventListener("pointermove", (e) => {
		if (e.pointerType !== "mouse") return;
		const i = rowIndex(targetRow(e.target));
		if (i >= 0) select(i, false);
	});

	const render = () => {
		list.replaceChildren(
			...matches.map((cmd) => {
				const li = el("li", c.cmd);
				li.setAttribute("role", "option");
				li.append(el("span", `${c.cmdName} ${ui.mono}`, cmd.name), el("span", c.cmdHint, cmd.hint));
				return li;
			}),
		);
		select(active, true);
	};
	const update = () => {
		const v = p.input.value;
		const arg = /^(\/\S+)\s+(\S*(?:\s+\S*)?)$/.exec(v);
		const argCmd = arg?.[1];
		const resolvedArg = argCmd ? resolveCommand(COMMANDS, argCmd, p.role) : undefined;
		const cmd = resolvedArg?.available ? resolvedArg.command : undefined;
		pathMenu = false;
		if (arg && cmd?.complete && (cmd.twoWords || !/\s/.test(arg[2]!))) {
			// One space between words, so an exact match is recognised however many were typed.
			const typed = arg[2]!.toLowerCase().replace(/\s+/g, " ");
			const choices = cmd.complete(p.role, typed, arg[2]!, () => document.activeElement === p.input && update());
			// An exact match is complete: don't offer the longer specs that contain it.
			matches = choices.some((m) => m.name.toLowerCase() === typed) ? [] : choices.map((m) => ({ ...m, value: `${cmd.name} ${m.name}` }));
			pathMenu = "path" in cmd && cmd.path === true;
		} else {
			// Commands that take an argument leave a space after the name, ready for it. An exact match is complete
			// (Enter sends it): don't offer the longer names that start with it, e.g. /clear-all for /clear.
			// A row shows the full name with its aliases in brackets, matches on either, and picks the full name.
			const available = listCommands(COMMANDS, p.role);
			const own = ownCommandNames();
			const names = commandWords;
			const typing = /^\/\S*$/.test(v);
			// The agent's own commands (skills), fetched once per session; they follow the app's.
			if (typing && isOnline() && requestRoleCommands(p.role, store.state?.roles[p.role]?.kind)) send({ type: "listCommands", role: p.role });
			const agent = typing ? roleCommands(p.role) : [];
			matches = typing && !available.some((entry) => names(entry).includes(v)) && !isAgentCommand(agent, v, own)
				? [
						...available.filter((entry) => names(entry).some((n) => n.startsWith(v))).map((entry) => {
							const status = entry.status?.();
							const name = entry.aliases?.length ? `${entry.name} (${entry.aliases.join(", ")})` : entry.name;
							return { name, hint: status ? `${entry.hint} (${status})` : entry.hint, value: entry.arg ? `${entry.name} ` : entry.name };
						}),
						...agentCommandRows(agent, v, own),
					]
				: [];
		}
		active = 0;
		list.hidden = !matches.length;
		if (matches.length) sizeRooms(p, list);
		render();
	};
	commandRefresh[p.role] = () => {
		syncHighlight();
		if (document.activeElement === p.input) update();
	};
	p.input.addEventListener("input", update);
	p.input.addEventListener("blur", () => pressing || close());
	// Sending clears the field without an input event.
	p.form.addEventListener("submit", close);
	return (ev) => {
		if (list.hidden || ev.isComposing) return false;
		const n = matches.length;
		if (ev.key === "ArrowDown" || ev.key === "ArrowUp") select((active + (ev.key === "ArrowDown" ? 1 : n - 1)) % n, true);
		else if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey && !ev.altKey)) pick(active);
		// "/" with the caret at the end picks the selected folder and goes into it (see slashCompletes).
		else if (ev.key === "/" && pathMenu && !ev.ctrlKey && !ev.metaKey && !ev.altKey && caretAtEnd(p.input) && slashCompletes(p.input.value)) pick(active, "/");
		else if (ev.key === "Escape") close();
		else return false;
		ev.preventDefault();
		return true;
	};
}

function placeholder(role: Role, steering: boolean, inLoop: boolean): string {
	const primary = role === primaryRole();
	const who = lowerLabel(role);
	const viewing = panes[role].viewing;
	if (steering && viewing) return `Message ${viewing.name} (via the ${who})…`;
	if (steering) return `Message the ${who} while it works…`;
	if (inLoop) return `Message the ${who} for its next loop turn…`;
	if (!primary) return `Ask the ${who}`;
	return loopOn() ? `What should the ${who} make?` : `Message the ${who}`;
}

/** Sync controls with the session state. */
/** `live` is false for the state that follows a session's history (see followLoopStage). */
export function renderPanes(live = true) {
	const state = store.state;
	// A working primary agent alone gets the larger share of the split.
	const roles = paneRoles();
	const working = roles.filter((r) => state?.roles[r]?.turn != null);
	$("panes").dataset.focus = working.length === 1 && working[0] === roles[0] ? "primary" : "";
	followLoopStage(working, live);
	const b = primaryPane();
	// No state means no primary pane (paneRoles() is empty).
	if (!b || b !== controlsPane || !state) return;
	const online = isOnline();
	const loop = loopOn();
	const research = state.research === true;
	b.loopToggle.setAttribute("aria-pressed", String(loop));
	b.loopSwitch.checked = loop;
	// Loops don't apply in research mode: its messages are plain chat.
	const researchTitle = "Loops are off in research mode";
	for (const ctl of [b.loopToggle, b.loopSwitch, b.rounds, b.finish]) {
		ctl.disabled = research;
		if (research) ctl.title = researchTitle;
		else ctl.removeAttribute("title");
	}
	if (!research) b.loopToggle.title = "When on, your message starts a build followed by review rounds with the simplifier. When off, it is a plain message to the builder.";
	b.finish.title = research ? researchTitle : "How a finished loop delivers its changes";
	b.research.hidden = !research;
	b.yolo.hidden = state.yolo !== true;
	// Controls of features the session doesn't have are hidden.
	const noLoop = !hasLoop();
	b.loopToggle.parentElement!.hidden = b.finish.hidden = noLoop;
	const inLoop = state.loop ?? false;
	if (document.activeElement !== b.rounds && state.rounds != null) b.rounds.value = String(state.rounds);
	if (state.finish) b.finish.value = state.finish;
	const continueLoop = b.continueLoop;
	continueLoop.hidden = noLoop || !state.canContinueLoop;
	continueLoop.disabled = !online || state.busy;
	// Stop & hand over: in the reviewing panes (every pane but the primary) while the loop allows it.
	for (const p of shownPanes()) {
		p.handOver.hidden = p === b || noLoop || !state.canHandOver;
		p.handOver.disabled = !online;
	}
	// Note where a finishing agent's snake was, so the next agent's can slither over from it.
	for (const p of shownPanes()) if (!p.busy.hidden && state.roles[p.role]?.turn == null) noteSnake(p.role);
	for (const p of shownPanes()) {
		const role = p.role;
		const r = state.roles[role];
		// A role the session doesn't have gets no pane.
		p.root.hidden = !r;
		p.root.querySelector('[data-q="name"]')!.textContent = roleLabel(role);
		p.tab.lastElementChild!.textContent = roleLabel(role);
		wakeupState(p, r?.wakeup);
		if (!r) continue;
		const busy = r.turn != null;
		const starting = p.busy.hidden && busy;
		if (starting) setBusyLabel(p.busy, "Working", true);
		p.busy.hidden = !busy;
		if (busy) crawl(p.busy);
		if (starting) handoff(role);
		p.root.classList.toggle(s.isBusy, busy);
		p.tab.classList.toggle(s.isBusy, busy);
		// During a loop either pane can stop it, even between turns.
		p.root.classList.toggle("can-stop", busy || inLoop);
		// Nothing left to stop, or another session on show: drop a pending first Ctrl+C and its hint.
		if (stopArmed?.pane === p && (!(busy || inLoop) || stopArmed.session !== sessionId)) disarmStop();
		// Queued steers wait for the next loop prompt; "Send now" is for chat turns only.
		p.root.classList.toggle("in-loop", inLoop);
		p.input.placeholder = placeholder(role, busy, inLoop);
		p.send.disabled = !online;
		for (const btn of p.log.querySelectorAll<HTMLButtonElement>("[data-edit-send]")) btn.disabled = p.send.disabled;
		for (const box of p.log.querySelectorAll("[data-edit-settings]")) editSettingsSync.get(box)?.();
		for (const btn of p.log.querySelectorAll<HTMLButtonElement>("[data-retry]")) btn.disabled = resendLocked(role);
		// While a subagent's window is viewed, the picker shows its model (else the main label), read-only.
		// The loop's simplifier can change model between its turns.
		p.picker.disabled = !online || busy || (role !== "simplifier" && inLoop) || !!p.viewing || !!r.fixed?.model;
		if (p.picker.disabled) closePicker(p);
		const label = baseLabel(r.spec);
		const sub = p.viewing;
		if (sub) {
			p.picker.textContent = sub.model ? modelEffortLabel(sub) : label;
			p.picker.title = sub.model ? `Subagent model: ${sub.model}${sub.effort ? `, ${sub.effort} effort` : ""}` : "Subagent model unknown";
		} else {
			p.picker.textContent = r.effortSupported && r.effort ? `${label} \u00b7 ${r.effort}` : label;
			const impl = role === primaryRole() ? store.state?.implementer : undefined;
			p.picker.title = r.fixed?.model ? (fixedWhy(role, "model") ?? "") : `${r.spec}${r.effortSupported ? `, ${r.effort ?? "default"} effort` : " (no effort setting)"}${impl ? `; implementers: ${implementerLabel(impl, ", ")} effort` : ""}`;
		}
		renderUsage(p.usage, r.usage, KIND_LABEL[r.kind] ?? r.kind);
	}
}

/** Why the role's model or effort can't be changed (RoleOption.fixed), or undefined when it can. */
function fixedWhy(role: Role | undefined, what: "model" | "effort"): string | undefined {
	const f = role ? store.state?.roles[role]?.fixed : undefined;
	return f?.[what] ? f.reason ?? `The ${roleLabel(role!)}'s ${what} is fixed.` : undefined;
}

/** A model spec's display name: the listed name, else a prettified id. */
function modelLabel(spec: string): string {
	const listed = listedSpecs().find((m) => m.spec === spec);
	if (listed) return listed.name;
	// The SDK lists aliases ("opus") while the session may hold a full id: label it by name, not the raw spec.
	return spec.startsWith("claude:") ? prettyModel(spec.slice(7)) : spec;
}

/** Every listed model as a `kind:id` spec with its display name. */
function listedSpecs(): { spec: string; name: string }[] {
	return Object.entries(store.models).flatMap(([kind, list]) => (list ?? []).map((m) => ({ spec: `${kind}:${m.id}`, name: m.name || m.id })));
}

const MODEL_CHOICES_MAX = 60;

/** The models `role` can run: all for the builder; read-only agents (the others) are sandboxed to Google's APIs. */
const runnable = (role: Role) => (role === primaryRole() ? () => true : readOnlyCanRun);

/** "/model" completions: listed models whose spec or name contains `typed`, the current one marked. */
function modelChoices(role: Role, typed: string): { name: string; hint: string }[] {
	// In the primary pane, "implementer" leads to the implementer models ("/model implementer <model>").
	const impl = role === primaryRole() ? store.state?.implementer : undefined;
	const sub = /^implementer\s+(\S*)$/.exec(typed);
	if (sub) {
		if (!impl) return [];
		return implementerModelChoices(sub[1]!, impl.model, store.models.claude ?? []).map((m) => ({ name: `implementer ${m.name}`, hint: `Implementer model: ${m.hint}` }));
	}
	if (/\s/.test(typed)) return [];
	const current = store.state?.roles[role]?.spec;
	// Listed last, so Tab still picks a model first; the trailing space makes picking it go on to the implementer models.
	const implementer = impl && "implementer".startsWith(typed) ? [{ name: "implementer ", hint: `The implementer subagents' model (now ${implementerModelLabel(impl.model)})` }] : [];
	return [
		...listedSpecs()
			.filter(({ spec, name }) => (spec.toLowerCase().includes(typed) || name.toLowerCase().includes(typed)) && runnable(role)(spec))
			// Hundreds of models: show the first few; typing narrows the rest.
			.slice(0, MODEL_CHOICES_MAX)
			.map(({ spec, name }) => ({ name: spec, hint: spec === current ? `${name} (current)` : name })),
		...implementer,
	];
}

/** "/effort" completions: the efforts the role's current model offers, e.g. only the listed siblings of an agy model. */
function effortChoices(role: Role, typed: string): { name: string; hint: string }[] {
	const r = store.state?.roles[role];
	if (!r) return [];
	const label = baseLabel(r.spec);
	return roleEfforts(r)
		.filter((e) => e.startsWith(typed))
		.map((e) => ({ name: e, hint: `${e === r.effort ? "Current effort" : "Effort"} for ${label}` }));
}

/** "/implementer" completions: the models and efforts; after a model, its effort. */
function implementerChoices(role: Role, typed: string): { name: string; hint: string }[] {
	const cur = store.state?.implementer;
	return role === primaryRole() && cur ? completeImplementer(typed, cur, store.models.claude ?? []) : [];
}

/** The effort named `w`, if any. */
const asEffort = (w?: string) => EFFORTS.find((e) => e === w);

/** An implementer model's display name: an alias's label, else the listed name, else the prettified id. */
const implementerModelLabel = (id: string) => implementerModelName(id, store.models.claude ?? []);

/** "Sonnet \u00b7 medium" (sep overrides the dot). */
const implementerLabel = (i: ImplementerSettings, sep = " \u00b7 ") => `${implementerModelLabel(i.model)}${sep}${i.effort}`;

/** /tag's argument: "push" (a tag name is typed freely). */
function tagChoices(_role: Role, typed: string): { name: string; hint: string }[] {
	return "push".startsWith(typed) ? [{ name: "push", hint: "Create the tag and push it" }] : [];
}

/** /rc's argument: "off" (turns remote control off; "on" is the bare command's synonym, not offered). */
function remoteChoices(_role: Role, typed: string): { name: string; hint: string }[] {
	return "off".startsWith(typed) ? [{ name: "off", hint: "Stop serving this page to your tailnet" }] : [];
}

/** Claude takes a separate effort; agy encodes it as a model id suffix (gemini-4-neon-high). */
const hasEffort = (spec: string) => spec.startsWith("claude:") || !!agyBase(spec);

/** The efforts a role's current model offers; empty when it has no effort setting. */
const roleEfforts = (r: { spec: string; effortSupported: boolean }): readonly Effort[] => (r.effortSupported ? effortsFor(r.spec) : []);

/** Applies an effort to `spec`: setEffort on Claude; on agy, a switch to the sibling model id unless it is `current`. */
function sendEffort(role: Role, spec: string, effort: Effort, current: string | undefined) {
	const base = agyBase(spec);
	if (!base) send({ type: "setEffort", role, effort });
	else if (`${base}-${effort}` !== current) send({ type: "setModel", role, spec: `${base}-${effort}` });
}

/** The effort-less base of an agy spec ("agy:gemini-4-neon"), or undefined. */
const agyBase = agyBaseOf;

/** The efforts a spec offers: all for Claude; for agy, those of the listed sibling ids. */
function effortsFor(spec: string): readonly Effort[] {
	const parsed = spec.startsWith("agy:") ? parseAgyEffort(spec.slice(4)) : undefined;
	if (!parsed) return EFFORTS;
	const list = store.models.agy ?? [];
	return EFFORTS.filter((e) => e === parsed.effort || list.some((m) => m.id === `${parsed.base}-${e}`));
}

/** A spec's name without its effort: "Gemini 4 Neon (High)" -> "Gemini 4 Neon". */
function baseLabel(spec: string): string {
	const base = agyBase(spec);
	if (!base) return modelLabel(spec);
	const name = stripEffort(modelLabel(spec));
	return name && name !== spec ? name : base.slice(4);
}

function closePopover(trigger: HTMLElement, pop: HTMLElement) {
	pop.hidden = true;
	trigger.setAttribute("aria-expanded", "false");
}

/** Closes the popover on a pointerdown outside the trigger's wrapper, or on Escape (refocusing the trigger). */
function bindPopoverDismiss(trigger: HTMLElement, pop: HTMLElement) {
	document.addEventListener("pointerdown", (ev) => {
		if (!pop.hidden && !trigger.parentElement!.contains(ev.target as Node)) closePopover(trigger, pop);
	});
	pop.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
		ev.stopPropagation();
		closePopover(trigger, pop);
		trigger.focus();
	});
}

const closePicker = (p: Pane) => closePopover(p.picker, p.pickerPop);

/** A popover choice; aria-pressed marks the current one. */
function option(label: string, on: boolean, pick: () => void, cls = c.pickOption): HTMLButtonElement {
	const b = el("button", cls, label);
	b.type = "button";
	b.setAttribute("aria-pressed", String(on));
	b.addEventListener("click", pick);
	return b;
}

let acCount = 0;
/** A model row's name over its hint. */
function acText(name: string, hint: string) {
	const t = el("span", c.acText);
	t.append(el("span", c.acName, name), el("span", `${c.acSpec} ${ui.mono}`, hint));
	return t;
}

/** A model autocomplete: a search input over a filtered, grouped listbox (Claude / Antigravity / OpenCode). Arrow keys
 *  move the highlight, Enter (or Tab, once something is typed) picks it, a click or tap picks a row. When the typed
 *  text isn't a listed spec, a last row offers it as is ("Use spec ..."): onPick(spec, true). `inline` keeps the list
 *  in the flow of a form instead of a popover, shown only while the input is focused (and until a pick). setText shows
 *  a chosen model's name without filtering by it. */
/** only: the models offered (the current one is always shown). */
function modelAutocomplete(o: {
	label: string;
	inline?: boolean;
	current: () => string;
	only?: (spec: string) => boolean;
	onPick: (spec: string, typed: boolean) => void;
}) {
	const id = `modelac${++acCount}`;
	const root = el("div", `${c.acBox}${o.inline ? ` ${c.acInline}` : ""}`);
	const input = el("input", `${c.acInput} ${ui.mono}`);
	input.type = "text";
	input.placeholder = "Search models or type a spec";
	input.autocomplete = "off";
	input.autocapitalize = "off";
	input.spellcheck = false;
	input.enterKeyHint = "go";
	input.setAttribute("role", "combobox");
	input.setAttribute("aria-label", o.label);
	input.setAttribute("aria-autocomplete", "list");
	input.setAttribute("aria-expanded", "true");
	input.setAttribute("aria-controls", `${id}-list`);
	const list = el("ul", c.acList);
	list.id = `${id}-list`;
	list.setAttribute("role", "listbox");
	list.setAttribute("aria-label", `${o.label}s`);
	root.append(input, list);
	type Row = { kind: "model" | "typed"; li: HTMLLIElement; spec: string };
	let rows: Row[] = [];
	let active = 0;
	// Filter only once the user types; a shown name (setText) or an empty box lists everything.
	let dirty = false;
	// An inline list is shown while the input has focus, until a pick, and again on typing or a click on the input.
	const setOpen = (open: boolean) => {
		if (!o.inline) return;
		list.hidden = !open;
		input.setAttribute("aria-expanded", String(open));
		if (open) rows[active]?.li.scrollIntoView({ block: "nearest" });
	};
	const select = (i: number, scroll: boolean) => {
		active = i;
		rows.forEach((r, j) => r.li.setAttribute("aria-selected", String(j === i)));
		const li = rows[i]?.li;
		if (li) input.setAttribute("aria-activedescendant", li.id);
		else input.removeAttribute("aria-activedescendant");
		if (scroll && !list.hidden) li?.scrollIntoView({ block: "nearest" });
	};
	const render = () => {
		const current = o.current();
		const entries = modelEntries(store.models, current, current ? baseLabel(current) : "").filter((e) => e.spec === current || !o.only || o.only(e.spec));
		const query = dirty ? input.value : "";
		const typedSpec = dirty ? customSpec(entries, query) : undefined;
		list.replaceChildren();
		rows = [];
		let group: string | undefined;
		// the row's li, before it is added to rows
		const row = (on: boolean) => {
			const li = el("li", c.acRow);
			li.id = `${id}-${rows.length}`;
			li.setAttribute("role", "option");
			li.dataset.current = String(on);
			list.append(li);
			return li;
		};
		for (const e of filterEntries(entries, query)) {
			if (e.group !== group) {
				group = e.group;
				const h = el("li", c.pickLabel, GROUP_LABEL[e.group]);
				h.setAttribute("role", "presentation");
				list.append(h);
			}
			const li = row(e.spec === current);
			li.append(acText(e.name, e.key));
			rows.push({ kind: "model", li, spec: e.spec });
		}
		if (typedSpec) {
			const li = row(false);
			li.append(acText(`Use spec \u201c${typedSpec}\u201d`, "Set this model spec as typed"));
			rows.push({ kind: "typed", li, spec: typedSpec });
		}
		if (!rows.length) {
			const none = el("li", c.acEmpty, "No models");
			none.setAttribute("role", "presentation");
			list.append(none);
		}
		// the current model's row, unless the user is typing
		select(Math.max(0, dirty ? 0 : rows.findIndex((r) => r.li.dataset.current === "true")), true);
	};
	const pick = (i: number) => {
		const r = rows[i];
		if (!r) return;
		setOpen(false);
		o.onPick(r.spec, r.kind === "typed");
	};
	input.addEventListener("input", () => {
		dirty = true;
		render();
		setOpen(true);
	});
	input.addEventListener("keydown", (ev) => {
		if (ev.isComposing) return;
		if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
			ev.preventDefault();
			if (list.hidden) return setOpen(true);
			if (rows.length) select((active + (ev.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length, true);
		} else if (ev.key === "Enter" || (ev.key === "Tab" && !ev.shiftKey && dirty && rows.length)) {
			ev.preventDefault();
			pick(active);
		}
	});
	if (o.inline) {
		list.hidden = true;
		input.setAttribute("aria-expanded", "false");
		input.addEventListener("focus", () => setOpen(true));
		input.addEventListener("click", () => setOpen(true));
		root.addEventListener("focusout", (ev) => {
			if (root.contains(ev.relatedTarget as Node | null)) return;
			// Leaving with typed text takes it (as Enter would), so what the field shows is what is used.
			if (dirty) pick(active);
			setOpen(false);
		});
	}
	const rowOf = (t: EventTarget | null) => rows.findIndex((r) => r.li === targetRow(t));
	// Mouse: keep the input focused; hover highlights.
	list.addEventListener("mousedown", (e) => e.preventDefault());
	list.addEventListener("mouseover", (e) => {
		const i = rowOf(e.target);
		if (i >= 0 && i !== active) select(i, false);
	});
	// Click, and a tap (which a scroll never becomes).
	list.addEventListener("click", (e) => {
		const i = rowOf(e.target);
		if (i >= 0) pick(i);
	});
	render();
	return {
		root,
		input,
		/** Focuses the input and, now that the list is on the page, brings the highlighted (current) model into view. */
		focus: () => {
			autoFocus(input, { preventScroll: true });
			rows[active]?.li.scrollIntoView({ block: "center" });
		},
		/** Shows `text` (a chosen model's name) in the input, listing every model again. */
		setText: (text: string) => {
			input.value = text;
			dirty = false;
			render();
		},
		/** Re-lists the models (the current one changed). */
		refresh: render,
		/** Picks the highlighted row if the user typed since the last pick, so what was typed is what gets used. */
		commit: () => {
			if (dirty) pick(active);
		},
	};
}

/** The model popover: a model list (picking a model sets it and keeps the popover open, marking it current) with one
 *  Effort slider below it for the role's model (the efforts of the model just picked; committing the slider sets the
 *  effort and closes). A model with no effort setting closes the popover on pick. For the primary role a footer
 *  opens a second step for the implementers (a model list and an effort slider). Returns a function that shows the
 *  model step. */
function initPicker(p: Pane): () => void {
	const pop = p.pickerPop;
	const close = () => closePicker(p);
	const currentRole = () => store.state?.roles[p.role];
	// The implementer step: its model list and effort slider (picking a model keeps it open; committing closes).
	const showImplementers = () => {
		const impl = store.state?.implementer;
		if (!impl) return showModels();
		const head = el("div", c.pickHead);
		const back = option("\u2039 Model", false, showModels, `${ui.ghost} ${c.pickBack}`);
		back.removeAttribute("aria-pressed");
		head.append(back, el("span", c.pickTitle, "Implementers"));
		const step = el("div", `${c.pickStep} ${c.pickStep2}`);
		step.append(head);
		const models = [...IMPLEMENTER_MODELS];
		if (!models.some((m) => m.id === impl.model)) models.push({ id: impl.model, label: implementerModelLabel(impl.model) });
		let model = impl.model;
		const buttons = models.map((m) =>
			option(m.label, m.id === model, () => {
				if (m.id !== model) send({ type: "setImplementer", model: m.id });
				model = m.id;
				models.forEach((x, i) => buttons[i]!.setAttribute("aria-pressed", String(x.id === model)));
				step.querySelector<HTMLElement>('[role="slider"]')?.focus();
			}),
		);
		step.append(...buttons);
		const cur = EFFORTS.indexOf(impl.effort);
		const { label, slider } = effortSlider(EFFORTS, cur >= 0 ? cur : 1, cur, (e) => {
			if (pop.hidden) return;
			close();
			if (e !== impl.effort) send({ type: "setImplementer", effort: e });
		});
		step.append(label, slider);
		pop.replaceChildren(step);
		(step.querySelector<HTMLElement>('[aria-pressed="true"]') ?? step.querySelector<HTMLElement>("button"))?.focus();
	};
	const showModels = () => {
		const step = el("div", c.pickStep);
		// The effort control under the list, for `shown`: the role's model, or the one just picked (marked current too).
		const effortBox = el("div", c.pickEffort);
		// `shown` is the model set from this popover (sent already; the state may not have caught up): the role's own at first.
		let shown = currentRole()?.spec ?? "";
		// Whether a model was picked here: then the effort the role runs at is not known until the state arrives.
		let picked = false;
		/** The slider's efforts for `spec` and its start stop (the effort the role runs at, else high). */
		const stopsFor = (spec: string) => {
			const r = currentRole();
			const base = agyBase(spec);
			const same = base ? agyBase(r?.spec ?? "") === base : r?.spec === spec;
			const efforts = effortsFor(spec);
			return { efforts, ...effortSliderStops(efforts, r?.effortSupported ? r.effort : undefined, same) };
		};
		const showEffort = () => {
			// A fixed effort: no control at all (the model may well have an effort setting).
			effortBox.hidden = !!currentRole()?.fixed?.effort;
			if (effortBox.hidden) return effortBox.replaceChildren();
			if (!hasEffort(shown)) {
				effortBox.replaceChildren(el("div", c.pickNote, "No effort setting for this model"));
				return;
			}
			const { efforts, start, current } = stopsFor(shown);
			const { label, slider } = effortSlider(efforts, start, current, (e) => {
				if (pop.hidden) return;
				close();
				// The model is set already (on pick); agy: the effort picks the sibling model id.
				if (agyBase(shown)) sendEffort(p.role, shown, e, shown);
				else if (picked || e !== currentRole()?.effort) sendEffort(p.role, shown, e, shown);
			});
			effortBox.replaceChildren(label, slider);
		};
		const ac = modelAutocomplete({
			label: "Model",
			current: () => shown,
			only: runnable(p.role),
			onPick: (spec, typed) => {
				const effortFixed = !!currentRole()?.fixed?.effort;
				// A listed agy model is a family of sibling ids, one per effort: take the one at the slider's start stop.
				const base = typed || effortFixed ? undefined : agyBase(spec);
				const stops = base && hasEffort(spec) ? stopsFor(spec) : undefined;
				const target = stops ? `${base}-${stops.efforts[stops.start]}` : spec;
				if (target !== shown) {
					send({ type: "setModel", role: p.role, spec: target });
					picked = true;
				}
				shown = target;
				if (hasEffort(target) && !effortFixed) {
					// keep the popover open: the effort slider now shows this model's efforts
					showEffort();
					ac.refresh();
					effortBox.querySelector<HTMLElement>('[role="slider"]')?.focus();
				} else close();
			},
		});
		step.append(ac.root, effortBox);
		showEffort();
		const impl = p.role === primaryRole() ? store.state?.implementer : undefined;
		if (impl) step.append(option(`Implementers: ${implementerLabel(impl)} \u203a`, false, showImplementers, `${c.pickOption} ${c.pickFoot}`));
		pop.replaceChildren(step);
		ac.focus();
	};
	return showModels;
}

/** An "Effort" label with a live value readout, and a slider over `stops`: drag (the thumb follows the pointer and
 *  commits on release), click a stop, or use the arrow/Home/End keys. Releasing or Enter/Space calls onCommit;
 *  pointercancel reverts. Stop `current` (-1 for none) is marked "(current)" in the readout. */
function effortSlider(stops: readonly Effort[], start: number, current: number, onCommit: (e: Effort) => void) {
	const n = stops.length;
	const fracOf = (i: number) => (n > 1 ? i / (n - 1) : 0);
	let idx = start;
	const value = el("span", c.pickValue);
	const label = el("div", `${c.pickLabel} ${c.pickLabelRow}`, "Effort");
	label.append(value);
	const slider = el("div", c.pickSlider);
	const rail = el("div", c.pickRail);
	const fill = el("div", c.pickFill);
	const thumb = el("div", c.pickThumb);
	thumb.tabIndex = 0;
	thumb.setAttribute("role", "slider");
	thumb.setAttribute("aria-label", "Effort");
	thumb.setAttribute("aria-valuemin", "0");
	thumb.setAttribute("aria-valuemax", String(n - 1));
	const marks = el("div", c.pickMarks);
	const names = stops.map((e, i) => {
		const left = `${fracOf(i) * 100}%`;
		const dot = el("span", c.pickNotch);
		const name = el("span", c.pickMark, e);
		dot.style.left = name.style.left = left;
		rail.append(dot);
		marks.append(name);
		return name;
	});
	rail.append(fill, thumb);
	slider.append(rail, marks);
	// show stop i (or a free position f while dragging); the readout and aria follow the nearest stop
	const show = (i: number, f = fracOf(i)) => {
		idx = i;
		slider.style.setProperty("--f", String(f));
		thumb.setAttribute("aria-valuenow", String(i));
		thumb.setAttribute("aria-valuetext", stops[i]!);
		value.textContent = stops[i]! + (i === current ? " (current)" : "");
		names.forEach((m, j) => m.classList.toggle(c.pickMarkOn!, j === i));
	};
	const at = (ev: PointerEvent) => {
		const box = rail.getBoundingClientRect();
		return box.width > 0 ? Math.min(1, Math.max(0, (ev.clientX - box.left) / box.width)) : 0;
	};
	const nearest = (f: number) => Math.round(f * (n - 1));
	const track = (ev: PointerEvent) => {
		const f = at(ev);
		show(nearest(f), f);
	};
	// the one pointer dragging, and the stop to revert to on pointercancel; other pointers are ignored
	let drag: { id: number; from: number } | undefined;
	const mine = (ev: PointerEvent) => drag?.id === ev.pointerId;
	slider.addEventListener("pointerdown", (ev) => {
		if (drag || ev.button > 0) return;
		ev.preventDefault(); // no text selection / focus loss while dragging
		drag = { id: ev.pointerId, from: idx };
		slider.setPointerCapture(ev.pointerId);
		slider.classList.add(c.pickDrag!);
		thumb.focus();
		track(ev);
	});
	slider.addEventListener("pointermove", (ev) => {
		if (mine(ev)) track(ev);
	});
	slider.addEventListener("pointerup", (ev) => {
		if (mine(ev)) onCommit(stops[nearest(at(ev))]!);
	});
	// a tap's click would come after pointerup has closed the popover and hit whatever lay under it; cancel it
	slider.addEventListener("touchend", (ev) => {
		if (ev.cancelable) ev.preventDefault();
	});
	slider.addEventListener("pointercancel", (ev) => {
		if (mine(ev)) show(drag!.from);
	});
	// every drag ends here (after pointerup/pointercancel, or when capture is lost without either)
	slider.addEventListener("lostpointercapture", (ev) => {
		if (!mine(ev)) return;
		drag = undefined;
		slider.classList.remove(c.pickDrag!);
	});
	thumb.addEventListener("keydown", (ev) => {
		const k = ev.key;
		const to = k === "ArrowLeft" || k === "ArrowDown" ? idx - 1 : k === "ArrowRight" || k === "ArrowUp" ? idx + 1 : k === "Home" ? 0 : k === "End" ? n - 1 : null;
		if (to !== null) {
			ev.preventDefault();
			show(Math.min(n - 1, Math.max(0, to)));
		} else if (k === "Enter" || k === " ") {
			ev.preventDefault();
			onCommit(stops[idx]!);
		}
	});
	show(idx);
	return { label, slider, focus: () => thumb.focus() };
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** How long a progress label stays up before another may slide in; changes in between collapse into the latest. */
const LABEL_HOLD_MS = 700;
const labelTimers = new WeakMap<HTMLElement, { last: number; timer?: ReturnType<typeof setTimeout> }>();

/**
 * Swap the progress label: the old one slides up and fades out while the new one comes in from below.
 * Swaps are debounced so a burst of events (e.g. many subagents) shows only the latest label.
 */
export function setBusyLabel(busy: HTMLElement, text: string, instant = false) {
	let t = labelTimers.get(busy);
	if (!t) labelTimers.set(busy, (t = { last: 0 }));
	clearTimeout(t.timer);
	const swap = () => {
		const box = busy.querySelector<HTMLElement>(`.${s.progressLabels}`)!;
		const cur = box.querySelector<HTMLElement>(`.${s.progressLabel}:not(.${s.leaving})`)!;
		if (cur.textContent === text) return;
		t.last = performance.now();
		if (instant || busy.hidden || document.hidden || reducedMotion.matches) {
			for (const x of box.querySelectorAll(`.${s.leaving}`)) x.remove();
			cur.textContent = text;
			return;
		}
		const next = el("span", s.progressLabel, text);
		cur.classList.add(s.leaving);
		cur.addEventListener("animationend", () => cur.remove(), { once: true });
		box.append(next);
	};
	const wait = t.last + LABEL_HOLD_MS - performance.now();
	if (!instant && !busy.hidden && !document.hidden && wait > 0) t.timer = setTimeout(swap, wait);
	else swap();
}

const SNAKE_SEGS = 28;
const SNAKE_LEN = 0.43; // fraction of the loop the snake covers
const LOOP_MS = 2400;

/** Point on a Gerono lemniscate (2:1 figure-eight) in the 28x14 viewBox, t in loop fractions. */
function lemniscate(u: number): [number, number] {
	const t = u * Math.PI * 2;
	return [14 + 11.5 * Math.cos(t), 7 + 5.75 * Math.sin(2 * t)];
}

function ouroborosSvg(): string {
	const pts: string[] = [];
	for (let i = 0; i <= 96; i++) pts.push(lemniscate(i / 96).map((v) => v.toFixed(2)).join(","));
	return `<svg class="${s.ouroboros}" viewBox="0 0 28 14" width="28" height="14" aria-hidden="true" focusable="false"><polyline class="${s.ouroTrack}" points="${pts.join(" ")}"></polyline><g class="${s.ouroSnake}">${snakeMarkup(SNAKE_SEGS, 0.6, 1.7, 1.3)}</g></svg>`;
}

/** Snake body: `segs` lines that thicken and brighten toward the head, then the head itself. */
function snakeMarkup(segs: number, baseW: number, addW: number, headR: number): string {
	let out = "";
	for (let i = 1; i <= segs; i++) {
		const k = i / segs;
		out += `<line stroke-width="${(baseW + addW * k * k).toFixed(2)}" stroke-opacity="${(0.25 + 0.75 * k).toFixed(2)}"></line>`;
	}
	return `${out}<circle r="${headR}"></circle>`;
}

/** Lay the snake's lines along `at` from `tail` over `len`, with the head circle at the front. */
function placeSnake(lines: Iterable<SVGLineElement>, head: SVGCircleElement, at: (u: number) => [number, number], tail: number, len: number) {
	const segs = [...lines];
	let prev = at(tail);
	segs.forEach((ln, i) => {
		const pt = at(tail + (len * (i + 1)) / segs.length);
		ln.setAttribute("x1", prev[0].toFixed(2));
		ln.setAttribute("y1", prev[1].toFixed(2));
		ln.setAttribute("x2", pt[0].toFixed(2));
		ln.setAttribute("y2", pt[1].toFixed(2));
		prev = pt;
	});
	head.setAttribute("cx", prev[0].toFixed(2));
	head.setAttribute("cy", prev[1].toFixed(2));
}

const crawling = new WeakSet<HTMLElement>();

/** Run the ouroboros along its lemniscate while the indicator is shown; static under reduced motion. */
function crawl(busy: HTMLElement) {
	if (crawling.has(busy)) return;
	const svg = busy.querySelector<SVGSVGElement>(`.${s.ouroboros}`);
	if (!svg) return;
	const lines = svg.querySelectorAll("line");
	const dot = svg.querySelector("circle")!;
	/** Place the snake with its head at loop position `head`. */
	const draw = (head: number) => placeSnake(lines, dot, lemniscate, head - SNAKE_LEN, SNAKE_LEN);
	if (reducedMotion.matches) return draw(0.6);
	crawling.add(busy);
	const start = performance.now();
	const frame = (now: number) => {
		if (busy.hidden || !busy.isConnected) {
			crawling.delete(busy);
			return;
		}
		draw(((now - start) / LOOP_MS) % 1);
		requestAnimationFrame(frame);
	};
	requestAnimationFrame(frame);
}

// Handoff: when one agent's turn ends and the other's starts, the snake slithers across between their indicators,
// shifting from the old role's colour to the new one's.
const HANDOFF_MS = 950;
const HANDOFF_WINDOW_MS = 10_000; // a later start counts as a handoff only if it follows the other's end this closely
const lastSnake: Partial<Record<Role, { x: number; y: number; at: number }>> = {};

const snakeSvg = (role: Role) => panes[role].busy.querySelector<SVGSVGElement>(`.${s.ouroboros}`);
const accentOf = (role: Role) => getComputedStyle(panes[role].root).getPropertyValue("--accent").trim();

function centre(node: Element): { x: number; y: number } | null {
	const r = node.getBoundingClientRect();
	return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
}

function noteSnake(role: Role) {
	const svg = snakeSvg(role);
	const pos = svg && centre(svg);
	if (pos) lastSnake[role] = { ...pos, at: performance.now() };
}

function handoff(to: Role) {
	// The other agent whose snake was noted most recently.
	const from = (Object.keys(lastSnake) as Role[]).filter((r) => r !== to && panes[r]).toSorted((a, b) => lastSnake[b]!.at - lastSnake[a]!.at)[0];
	if (!from) return;
	const src = lastSnake[from];
	delete lastSnake[from];
	const svg = snakeSvg(to);
	const dest = svg && centre(svg);
	if (!src || !dest || document.hidden || reducedMotion.matches || performance.now() - src.at > HANDOFF_WINDOW_MS) return;
	slither(src, svg, dest, accentOf(from), accentOf(to));
}

let flight: (() => void) | null = null;
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Fly a snake from `src` to the `target` indicator, tracking it as the panes reflow, then reveal the target's own. */
function slither(src: { x: number; y: number }, target: SVGSVGElement, dest: { x: number; y: number }, fromColour: string, toColour: string) {
	flight?.();
	const LEN = 0.32; // body length as a fraction of the journey
	const overlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	overlay.setAttribute("aria-hidden", "true");
	overlay.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:50;overflow:visible";
	overlay.innerHTML = `<g stroke-linecap="round">${snakeMarkup(40, 1, 3.2, 2.6)}</g>`;
	const body = overlay.querySelector("g")!;
	const lines = overlay.querySelectorAll("line");
	const head = overlay.querySelector("circle")!;
	document.body.append(overlay);
	const own = target.querySelector<SVGGElement>(`.${s.ouroSnake}`)!;
	own.style.opacity = "0";
	own.style.transition = "opacity 0.25s";

	const dist = Math.hypot(dest.x - src.x, dest.y - src.y);
	const amp = Math.min(18, dist * 0.06); // sideways sway of the slither
	const WAVES = 3;
	/** Point on the path at journey fraction u: the straight line, swaying side to side, calm at both ends. */
	const at = (u: number): [number, number] => {
		u = Math.max(0, Math.min(1, u));
		const dx = dest.x - src.x, dy = dest.y - src.y;
		const len = Math.hypot(dx, dy) || 1;
		const sway = amp * Math.sin(u * Math.PI * 2 * WAVES) * Math.sin(u * Math.PI);
		return [src.x + dx * u - (dy / len) * sway, src.y + dy * u + (dx / len) * sway];
	};
	const start = performance.now();
	let raf = 0;
	const finish = () => {
		cancelAnimationFrame(raf);
		overlay.remove();
		own.style.opacity = "";
		flight = null;
	};
	flight = finish;
	const frame = (now: number) => {
		const t = Math.min(1, (now - start) / HANDOFF_MS);
		dest = centre(target) ?? dest;
		// The head runs past the end by the body length so the tail arrives too.
		const h = ease(t) * (1 + LEN);
		const tail = h - LEN;
		const pct = (ease(t) * 100).toFixed(1);
		body.style.stroke = body.style.fill = `color-mix(in oklch, ${toColour} ${pct}%, ${fromColour})`;
		placeSnake(lines, head, at, tail, LEN);
		// Shrink into the small indicator as it arrives.
		head.setAttribute("r", (2.6 - 1.3 * Math.max(0, (h - 0.85) / (0.15 + LEN))).toFixed(2));
		if (h >= 1) own.style.opacity = "";
		if (t < 1 && target.isConnected && !target.closest("[hidden]")) raf = requestAnimationFrame(frame);
		else finish();
	};
	raf = requestAnimationFrame(frame);
}

/** Point the composer bar's model and context at a viewed subagent, or (undefined) back at the main agent. */
export function viewSubagent(role: Role, sub: Subagent | undefined) {
	const p = panes[role];
	p.viewing = sub;
	showMeter(role, sub ? sub.ctx : p.ctx);
	renderPanes();
}

/** Record the main agent's context use (undefined: unknown), shown unless a subagent is being viewed. A subagent's
 *  goes to it in transcript.ts. */
export function setContext(role: Role, ctx: ContextUsage | undefined) {
	const p = panes[role];
	p.ctx = ctx;
	if (!p.viewing) showMeter(role, ctx);
}

/** Show how much of a context window is used, or hide the meter (undefined: unknown). */
function showMeter(role: Role, ctx: ContextUsage | undefined) {
	const m = panes[role].context;
	if (!ctx || !(ctx.size > 0)) {
		m.hidden = true;
		return;
	}
	const pct = contextPercent(ctx);
	m.hidden = false;
	m.dataset.level = contextLevel(ctx);
	m.style.setProperty("--pct", String(pct));
	m.setAttribute("aria-valuenow", String(pct));
	m.setAttribute("aria-label", `Context: ${contextTitle(ctx)}`);
	(m.querySelector('[data-q="contextPct"]') as HTMLElement).textContent = `${pct}%`;
	renderContextPop(m.querySelector('[data-q="contextPop"]') as HTMLElement, ctx);
}

/** The breakdown shown on hovering or focusing the context meter. */
function renderContextPop(pop: HTMLElement, ctx: ContextUsage) {
	const rows = contextBreakdown(ctx);
	const head = el("div", c.contextPopHead);
	head.append(el("span", null, "Context"), el("span", null, `${formatTokens(ctx.used)} / ${formatTokens(ctx.size)}`));
	const list = el("dl", c.contextRows);
	for (const r of rows) {
		const share = ctx.size > 0 ? (r.tokens / ctx.size) * 100 : 0;
		list.append(el("dt", null, r.name), el("dd", null, `${formatTokens(r.tokens)}${share >= 0.5 ? ` \u00b7 ${Math.round(share)}%` : ""}`));
	}
	const free = Math.max(0, ctx.size - ctx.used);
	list.append(el("dt", c.contextFree, "Free"), el("dd", c.contextFree, formatTokens(free)));
	const note = ctx.categories?.length ? "As of the end of the last turn" : rows.length ? "From the last response's token counts" : "";
	pop.replaceChildren(head, list, ...(note ? [el("div", c.contextNote, note)] : []));
}

/** Sending anything (or replaying a session's history) jumps to the latest message and pins the chat there again. */
export function pinLog(p: Pane) {
	p.stick = true;
	// A lone banner stays at its top (e.g. /btw adds nothing to the log); what comes next is pinned by the observer.
	if (!bannerAlone(p.role)) p.log.scrollTop = p.log.scrollHeight;
	// The scroll may not change (an emptied log), which fires no event: hide a jump button left from before.
	p.syncToBottom();
}

/** Send as the composer would right now: a steer while a turn runs (to the subagent being viewed), else loop or chat. plain: a chat even when Loop would take it (/q). */
function routeMessage(p: Pane, text: string, shown: Shown = { att: {} }, plain = false) {
	const extra = shown.att;
	const role = p.role;
	const auto = !plain && role === primaryRole(); // Loop only takes the primary role's messages
	pinLog(p);
	// A bare reset command is always a chat: the server resets (or refuses) it, even during a loop.
	if (/^\/(clear|clear-all|ca)$/.test(text.trim()) && !extra.images?.length && !extra.files?.length) {
		send({ type: "chat", role, text });
		return;
	}
	// During a loop a waiting role's message is queued for its next loop prompt.
	if (store.state?.roles[role]?.turn != null || store.state?.loop) {
		const v = p.viewing;
		const to = v && { to: { id: v.id, name: v.name, ...(v.agentId && { agentId: v.agentId }) } };
		sendShown(shown, { type: "steer", role, text, ...extra, ...to });
	} else sendShown(shown, auto && loopOn() ? { type: "loop", task: text, ...extra } : { type: "chat", role, text, ...extra });
}

/** Taken attachments, with the pending bubble shown while they are read and sent (none when there were none). */
interface Shown {
	att: Taken;
	upload?: PendingHandle;
}

/** Takes the composer's attachments; a message that carries some gets a pending bubble while they are read and sent. */
async function takeShown(p: Pane, text: string): Promise<Shown> {
	if (!p.attachments.count()) return { att: await p.attachments.take() };
	const upload = beginPending(p.role, p.log, text, p.attachments.list(), () => void (p.input.value ||= text), () => pinLog(p));
	try {
		return { att: await p.attachments.take(upload.read), upload };
	} catch (e) {
		upload.cancel();
		throw e;
	}
}

/** Sends a message; one with a pending bubble carries its request id (so a rejection finds it) and moves it on. */
function sendShown({ upload }: Shown, msg: ClientMessage) {
	// Sent first: `upload?.sent(send(...))` would skip the send itself for a message without attachments.
	const ok = send(upload ? { ...msg, id: upload.id } : msg);
	upload?.sent(ok);
}

/** Send a message from outside the composer (its draft and attachments untouched); false when its Send is disabled. */
export function sendMessage(role: Role, text: string): boolean {
	const p = panes[role];
	if (!p || p.send.disabled) return false;
	routeMessage(p, text);
	return true;
}

const editField = (label: string, f: HTMLElement) => {
	const l = el("label", c.editField, label);
	l.append(f);
	return l;
};

/** The model and effort fields of the inline message editor: a model autocomplete (its list drops down only while the
 *  field is focused) and an effort select for the chosen model, both prefilled with the role's current choice.
 *  `value()` is what an edit should send besides the text (agy: the effort is part of the spec), or undefined while
 *  nothing differs from the role's settings; it also takes text typed in the model field without picking a row.
 *  Both fields are off while resendLocked(role). */
/** Each open editor's settings fields → their enable/disable sync (see editSettings). */
const editSettingsSync = new WeakMap<Element, () => void>();

export function editSettings(role: Role): { root: HTMLElement; value: () => { spec?: string; effort?: Effort } | undefined } {
	const r = store.state?.roles[role];
	const current = r?.spec ?? "";
	const currentEffort = r?.effortSupported ? r.effort : undefined;
	const root = el("div", c.editSettings);
	const effort = el("select");
	effort.setAttribute("aria-label", "Effort");
	let spec = current;
	const model = modelAutocomplete({
		label: "Model",
		inline: true,
		current: () => spec,
		only: runnable(role),
		onPick: (picked, typed) => {
			spec = picked;
			model.setText(typed ? picked : baseLabel(picked));
			fillEfforts();
		},
	});
	model.setText(current ? baseLabel(current) : "");
	function fillEfforts() {
		const prev = effort.value || currentEffort || "";
		const efforts = effortsFor(spec);
		effort.replaceChildren(...efforts.map((e) => Object.assign(el("option", null, e), { value: e })));
		effort.disabled = !hasEffort(spec) || !!r?.fixed?.effort;
		if (effort.disabled) effort.replaceChildren(Object.assign(el("option", null, "n/a"), { value: "" }));
		else effort.value = efforts.includes(prev as Effort) ? prev : (parseAgyEffort(spec.slice(4))?.effort ?? efforts[0]!);
		sync();
	}
	fillEfforts();
	root.append(editField("Model", model.root), editField("Effort", effort));
	// Neither can change: no fields to show.
	root.hidden = !!r?.fixed?.model && !!r.fixed.effort;
	function sync() {
		const now = store.state?.roles[role];
		const locked = resendLocked(role);
		model.input.disabled = locked || !!now?.fixed?.model;
		effort.disabled = locked || !hasEffort(spec) || !!now?.fixed?.effort;
	}
	// renderPanes calls sync as the role's state changes (a turn ending, going offline) while the editor is open.
	root.dataset.editSettings = "";
	editSettingsSync.set(root, sync);
	return {
		root,
		value() {
			// Text typed without picking a row: use what it matches (or as a spec), as the field shows.
			model.commit();
			const e = effort.disabled ? undefined : (effort.value as Effort);
			const base = agyBase(spec);
			const sent = base && e ? `${base}-${e}` : spec;
			const specChanged = sent !== current;
			const effortChanged = !base && !!e && e !== currentEffort;
			if (!specChanged && !effortChanged) return undefined;
			return { ...(specChanged && { spec: sent }), ...(effortChanged && { effort: e }) };
		},
	};
}

/** Retrying or editing with another model needs the role idle: off when offline, mid-turn or in a loop, like the picker. */
export function resendLocked(role: Role): boolean {
	const state = store.state;
	return !isOnline() || !state?.roles[role] || state.roles[role].turn != null || !!state.loop;
}

/** Appends a slash command's user bubble and a pending notice to the log; runs the request and returns the notice with the outcome. */
/** Shows a slash command and a pending notice in the log, then runs its request. error: why it failed, from a
 *  thrown error or the reply's own error field; rejected: the server refused it (RequestRejected). */
async function runCommand<R extends { type: string; error?: string }>(
	log: HTMLElement,
	command: string,
	pending: string,
	msg: ClientMessage,
	timeoutMs: number,
): Promise<{ note: HTMLElement; reply?: Reply<R>; error?: string; rejected: boolean }> {
	const said = el("div", `${tr.userWrap} ${tr.msg}`);
	said.append(el("div", tr.user, command));
	const note = el("div", tr.notice, pending);
	appendToLog(log, said, note);
	try {
		const reply = await request<R>(msg, { timeoutMs });
		return { note, reply, error: reply.error, rejected: false };
	} catch (e) {
		return { note, error: e instanceof Error ? e.message : String(e), rejected: e instanceof RequestRejected };
	}
}

/** Turns a command's pending notice into an error. */
function failNote(note: HTMLElement, text: string) {
	note.className = tr.error!;
	note.textContent = text;
}

/** /restart: the server restarts; the socket then reconnects to the new process and the page reloads. */
async function restartHarness(log: HTMLElement, command: string) {
	const { note, error } = await runCommand<Extract<ServerMessage, { type: "restarted" }>>(log, command, store.restartVersion ? `Restarting into v${store.restartVersion}…` : "Restarting…", { type: "restart" }, 300_000);
	if (error) failNote(note, `Restart failed: ${error}`);
}

/** /rc off: asks the server to stop serving the page on the tailnet, then reports it in the log. */
async function disableRemoteControl(log: HTMLElement, command: string) {
	const { note, error, rejected } = await runCommand<Extract<ServerMessage, { type: "remoteDisabled" }>>(log, command, "Turning off remote control…", { type: "disableRemote" }, 60_000);
	// The server answers after the proxy stopped, which closes this page's own socket when it was opened through it.
	if (error && !rejected && location.protocol === "https:" && !isOnline()) {
		note.textContent = "Remote control off. This page was open through it, so it disconnected.";
	} else if (error) failNote(note, `Turning off remote control failed: ${error}`);
	else note.textContent = "Remote control off.";
}

/** /rc: asks the server to serve the page on the tailnet, then shows the Phone URL (or why not) in the log. */
async function enableRemoteControl(log: HTMLElement, command: string) {
	const { note, reply, error } = await runCommand<Extract<ServerMessage, { type: "remoteEnabled" }>>(log, command, "Starting remote control…", { type: "enableRemote" }, 60_000);
	const url = reply?.url;
	if (url) {
		const a = el("a", null, url);
		a.href = url;
		a.target = "_blank";
		a.rel = "noopener";
		note.replaceChildren("Remote control on. Open on a device in your tailnet: ", a);
	} else failNote(note, `Remote control failed: ${error ?? "unknown error"}`);
}
