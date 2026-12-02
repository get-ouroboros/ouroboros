// One pane per role: header, transcript log, and the composer with its model/effort pickers.

import type { Effort, Role } from "../../src/types.ts";
import { type Attachments, initAttachments } from "./attachments.ts";
import c from "./composer.module.css";
import { flash, isOnline, send } from "./connection.ts";
import { $, cap, el, icon, ui } from "./dom.ts";
import s from "./panes.module.css";
import type { ToolData } from "./transcript.ts";
import { EFFORTS, KIND_LABEL, pref, ROLES, store } from "./store.ts";
import { renderUsage } from "./usage.ts";

const CUSTOM = "__custom";
/** REPL commands offered by the composer's autocomplete. */
const COMMANDS = [{ name: "/new", hint: "Reset both agents" }];
const loopPref = pref("loopMode", "on", ["on", "off"]);

export interface Turn {
	box: HTMLElement;
	block: HTMLElement | null;
	kind: string | null;
	/** The latest top-level tool run, for grouping consecutive same-name calls. */
	group?: { name: string; first: HTMLDetailsElement; list?: HTMLElement };
	/** The card listing this turn's subagents, created on the first subagent call. */
	agents?: AgentCard;
}

/** Lists a turn's subagents; selecting one shows its transcript in the pane log in place of the main one. */
export interface AgentCard {
	list: HTMLElement;
	count: HTMLElement;
	/** The "Main agent" entry. */
	main: HTMLButtonElement;
	/** The pane log's subagent view: a back bar and the selected subagent's log. */
	view: HTMLElement;
	title: HTMLElement;
	selected?: Subagent;
	/** The main transcript's scroll state, restored when going back to it. */
	mainScroll?: { top: number; stick: boolean };
}

/** One subagent call: its card row and its own transcript, kept out of the main one. */
export interface Subagent {
	card: AgentCard;
	item: HTMLButtonElement;
	name: string;
	summary: string;
	status: string;
	log: HTMLElement;
	/** The text block being streamed into, reset by a tool call. */
	block: HTMLElement | null;
}

export interface Pane {
	role: Role;
	root: HTMLElement;
	log: HTMLElement;
	form: HTMLFormElement;
	input: HTMLTextAreaElement;
	send: HTMLButtonElement;
	model: HTMLSelectElement;
	custom: HTMLInputElement;
	effort: HTMLSelectElement;
	reset: HTMLButtonElement;
	review: HTMLButtonElement;
	continueLoop: HTMLButtonElement;
	/** Plan usage and its trajectory, in the pane header. */
	usage: HTMLElement;
	/** Progress indicator above the composer, shown while the agent works. */
	busy: HTMLElement;
	/** Pinned to the log's top-right corner: the latest turn's subagent card. */
	dock: HTMLElement;
	rounds: HTMLInputElement;
	loopToggle: HTMLButtonElement;
	attachments: Attachments;
	stick: boolean;
	turns: Map<number, Turn>;
	tools: Map<string, ToolData>;
	subagents: Map<string, Subagent>;
}

export const panes = {} as Record<Role, Pane>;
let loopMode = loopPref.get() === "on";

/** State classes on a pane root that other components' styles key off. */

/** A pane's markup. Static (no model output); classes come from the CSS modules. */
const paneHtml = () => `
	<div class="${s.head}">
		<span class="${s.roleDot}" aria-hidden="true"></span>
		<h2 data-q="name"></h2>
		<span data-q="usage" hidden></span>
		<span class="${ui.spacer}"></span>
		<button class="${ui.ghost} builder-only" data-q="continueLoop" hidden title="Re-run the step the loop was stopped at, then its remaining steps">Continue loop</button>
		<button class="${ui.ghost} builder-only" data-q="review" title="Run review rounds on what the builder has already done">Review existing work</button>
		<button class="${ui.ghost}" data-q="reset" title="Start a fresh conversation">New chat</button>
	</div>
	<div class="${s.logWrap}">
		<div class="${s.log}" role="log" data-q="log"></div>
		<div class="${s.dock}" data-q="dock"></div>
	</div>
	<div class="${s.progress}" data-q="busy" role="status" hidden><span class="${s.progressBar}" aria-hidden="true"><span class="${s.progressSeg}"></span></span><span class="${s.progressLabels}"><span class="${s.progressLabel}">Working</span></span></div>
	<form class="${c.composer}" data-q="form">
		<ul class="${c.cmdMenu}" role="listbox" aria-label="Commands" data-q="menu" hidden></ul>
		<textarea rows="1" aria-label="Message" aria-autocomplete="list" data-q="input"></textarea>
		<div class="${c.bar}" data-q="bar">
			<select class="${c.model}" aria-label="Model" data-q="model"></select>
			<input class="${c.custom} ${ui.mono}" data-q="custom" hidden placeholder="claude:… or agy:… then Enter" aria-label="Custom model spec">
			<select class="${c.effort}" aria-label="Effort" data-q="effort"></select>
			<span class="${ui.spacer}" data-q="spacer"></span>
			<span class="${c.loopControls} builder-only">
				<button type="button" class="${c.loopToggle}" data-q="loopToggle" aria-pressed="true" title="When on, your message starts a build followed by review rounds with the simplifier. When off, it is a plain message to the builder."></button>
				<label class="${c.rounds}" data-q="roundsLabel" title="Review rounds after the build"><input type="number" min="0" max="20" aria-label="Review rounds" data-q="rounds"> rounds</label>
			</span>
			<button type="submit" class="${c.send} ${ui.round} ${ui.primary}" data-q="send" aria-label="Send" title="Send"></button>
			<button type="button" class="${c.stopTurn} ${ui.round} ${ui.primary}" data-q="stopTurn" aria-label="Stop" title="Stop"></button>
		</div>
	</form>`;

export function createPanes(renderState: () => void) {
	$("panes").className = s.panes;
	for (const role of ROLES) {
		const root = el("section", s.pane);
		root.innerHTML = paneHtml();
		root.dataset.role = role;
		$("panes").append(root);
		const q = <T extends Element>(name: string) => root.querySelector(`[data-q="${name}"]`) as T;
		const form = q<HTMLFormElement>("form");
		const input = q<HTMLTextAreaElement>("input");
		const p: Pane = {
			role,
			root,
			log: q("log"),
			form,
			input,
			send: q("send"),
			model: q("model"),
			custom: q("custom"),
			effort: q("effort"),
			reset: q("reset"),
			review: q("review"),
			continueLoop: q("continueLoop"),
			usage: q("usage"),
			busy: q("busy"),
			dock: q("dock"),
			rounds: q("rounds"),
			loopToggle: q("loopToggle"),
			attachments: initAttachments(form, input, q("bar"), q("spacer")),
			stick: true,
			turns: new Map(),
			tools: new Map(),
			subagents: new Map(),
		};
		panes[role] = p;
		q("name").textContent = cap(role);
		p.input.title = "Enter to send, Shift+Enter for a new line";
		p.log.dataset.empty = role === "builder" ? "What should we build?" : "Reviews the builder's work and suggests what to cut. It never edits files.";
		p.send.append(icon("send"));
		const stopTurn = q<HTMLButtonElement>("stopTurn");
		stopTurn.append(icon("stop"));
		stopTurn.addEventListener("click", () => send({ type: "stop" }));
		p.log.addEventListener("scroll", () => {
			p.stick = p.log.scrollHeight - p.log.scrollTop - p.log.clientHeight < 40;
		});
		p.effort.append(new Option("default effort", ""), ...EFFORTS.map((e) => new Option(e, e)));

		p.form.addEventListener("submit", async (ev) => {
			ev.preventDefault();
			const text = p.input.value.trim();
			if ((!text && !p.attachments.count()) || p.send.disabled) return;
			p.input.value = "";
			let images;
			try {
				images = await p.attachments.take();
			} catch (e) {
				p.input.value ||= text;
				return flash(e instanceof Error ? e.message : String(e));
			}
			const extra = images.length ? { images } : {};
			if (store.state?.roles[role].turn != null) send({ type: "steer", role, text, ...extra });
			else send(role === "builder" && loopMode ? { type: "loop", task: text, ...extra } : { type: "chat", role, text, ...extra });
		});
		const menu = initCommandMenu(p, q("menu"));
		p.input.addEventListener("keydown", (ev) => {
			if (menu(ev)) return;
			if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
				ev.preventDefault();
				p.form.requestSubmit();
			}
		});
		p.model.addEventListener("change", () => {
			if (p.model.value === CUSTOM) {
				p.custom.hidden = false;
				p.custom.focus();
			} else {
				p.custom.hidden = true;
				send({ type: "setModel", role, spec: p.model.value });
			}
		});
		p.custom.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" && p.custom.value.trim()) {
				send({ type: "setModel", role, spec: p.custom.value.trim() });
				p.custom.value = "";
				p.custom.hidden = true;
			} else if (ev.key === "Escape") {
				p.custom.hidden = true;
				renderState();
			}
		});
		p.effort.addEventListener("change", () => send({ type: "setEffort", role, effort: p.effort.value as Effort }));
		p.reset.addEventListener("click", () => send({ type: "reset", role }));
	}

	const b = panes.builder;
	b.loopToggle.append(icon("loop"), el("span", null, "Loop"));
	b.loopToggle.addEventListener("click", () => {
		loopMode = !loopMode;
		loopPref.set(loopMode ? "on" : "off");
		renderPanes();
	});
	b.review.addEventListener("click", () => send({ type: "loop" }));
	const continueLoop = b.continueLoop;
	continueLoop.addEventListener("click", () => send({ type: "continueLoop" }));
	b.rounds.addEventListener("change", () => send({ type: "setRounds", rounds: Number(b.rounds.value) }));
}

/** Wires the slash-command menu; returns a keydown handler that reports whether it consumed the key. */
function initCommandMenu(p: Pane, list: HTMLUListElement): (ev: KeyboardEvent) => boolean {
	let matches: typeof COMMANDS = [];
	let active = 0;
	const close = () => {
		list.hidden = true;
		matches = [];
	};
	const pick = (i: number) => {
		p.input.value = matches[i]!.name;
		close();
		p.input.focus();
	};
	const render = () => {
		list.replaceChildren(
			...matches.map((cmd, i) => {
				const li = el("li", c.cmd);
				li.setAttribute("role", "option");
				li.setAttribute("aria-selected", String(i === active));
				li.append(el("span", `${c.cmdName} ${ui.mono}`, cmd.name), el("span", c.cmdHint, cmd.hint));
				li.addEventListener("mousedown", (e) => {
					e.preventDefault();
					pick(i);
				});
				return li;
			}),
		);
	};
	const update = () => {
		const v = p.input.value;
		matches = /^\/\S*$/.test(v) ? COMMANDS.filter((cmd) => cmd.name.startsWith(v) && cmd.name !== v) : [];
		active = 0;
		list.hidden = !matches.length;
		render();
	};
	p.input.addEventListener("input", update);
	p.input.addEventListener("blur", close);
	return (ev) => {
		if (list.hidden || ev.isComposing) return false;
		if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
			active = (active + (ev.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length;
			render();
		} else if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey)) pick(active);
		else if (ev.key === "Escape") close();
		else return false;
		ev.preventDefault();
		return true;
	};
}

function placeholder(role: Role, steering: boolean): string {
	if (steering) return `Message the ${role} while it works…`;
	if (role === "simplifier") return "Ask the simplifier (/new to start fresh)";
	return loopMode ? "What should the builder make? (/new to start fresh)" : "Message the builder (/new to start fresh)";
}

/** Sync controls with the session state. */
export function renderPanes() {
	const state = store.state;
	const online = isOnline() && !!state;
	const b = panes.builder;
	b.loopToggle.setAttribute("aria-pressed", String(loopMode));
	b.rounds.closest<HTMLElement>("label")!.hidden = !loopMode;
	if (!state) {
		for (const role of ROLES) panes[role].input.placeholder = placeholder(role, false);
		return;
	}
	if (document.activeElement !== b.rounds) b.rounds.value = String(state.rounds);
	b.review.disabled = !online || state.busy;
	const continueLoop = b.continueLoop;
	continueLoop.hidden = !state.canContinueLoop;
	continueLoop.disabled = !online || state.busy;
	for (const role of ROLES) {
		const p = panes[role];
		const r = state.roles[role];
		const busy = r.turn != null;
		if (p.busy.hidden && busy) setBusyLabel(p.busy, "Working", true);
		p.busy.hidden = !busy;
		if (busy) wander(p.busy);
		p.root.classList.toggle(s.isBusy, busy);
		// During a loop either pane can stop it, even between turns.
		p.root.classList.toggle("can-stop", busy || state.loop);
		// Queued steers wait for the next loop prompt; "Send now" is for chat turns only.
		p.root.classList.toggle("in-loop", state.loop);
		p.input.placeholder = placeholder(role, busy);
		p.send.disabled = !online || (!busy && state.loop);
		const locked = !online || busy || state.loop;
		p.model.disabled = p.reset.disabled = locked;
		p.effort.disabled = locked || !r.effortSupported;
		p.effort.title = r.effortSupported ? "Reasoning effort" : "This backend encodes effort in the model id";
		p.effort.value = r.effortSupported ? (r.effort ?? "") : "";
		fillModels(p, r.spec);
		renderUsage(p.usage, r.usage);
	}
}

function fillModels(p: Pane, current: string) {
	const groups: HTMLOptGroupElement[] = [];
	let found = false;
	for (const [kind, list] of Object.entries(store.models)) {
		const g = document.createElement("optgroup");
		g.label = KIND_LABEL[kind] ?? kind;
		for (const m of list ?? []) {
			const spec = `${kind}:${m.id}`;
			found ||= spec === current;
			g.append(new Option(m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id, spec));
		}
		groups.push(g);
	}
	const extra: HTMLOptionElement[] = [];
	if (!found) extra.push(new Option(current, current));
	extra.push(new Option("Custom spec…", CUSTOM));
	p.model.replaceChildren(...groups, ...extra);
	p.model.value = current;
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** Swap the progress label: the old one slides up and fades out while the new one comes in from below. */
export function setBusyLabel(busy: HTMLElement, text: string, instant = false) {
	const box = busy.querySelector<HTMLElement>(`.${s.progressLabels}`)!;
	const cur = box.querySelector<HTMLElement>(`.${s.progressLabel}:not(.${s.leaving})`)!;
	if (cur.textContent === text) return;
	if (instant || busy.hidden || reducedMotion.matches) {
		for (const x of box.querySelectorAll(`.${s.leaving}`)) x.remove();
		cur.textContent = text;
		return;
	}
	const next = el("span", s.progressLabel, text);
	cur.classList.add(s.leaving);
	cur.addEventListener("animationend", () => cur.remove(), { once: true });
	box.append(next);
}

const wandering = new WeakSet<HTMLElement>();

/** Drift the progress segment smoothly toward randomly picked positions and widths while the bar is shown. */
function wander(busy: HTMLElement) {
	if (wandering.has(busy)) return;
	const seg = busy.querySelector<HTMLElement>(`.${s.progressSeg}`);
	if (!seg) return;
	wandering.add(busy);
	let x = 0, w = 0.2, tx = 0.4, tw = 0.3, retarget = 0, last = performance.now();
	const frame = (now: number) => {
		if (busy.hidden || !busy.isConnected) {
			wandering.delete(busy);
			return;
		}
		const dt = Math.min(now - last, 100);
		last = now;
		if (reducedMotion.matches) {
			seg.style.transform = "";
			seg.style.width = "";
		} else {
			if (now >= retarget) {
				tw = 0.12 + Math.random() * 0.33;
				tx = Math.random() * (1 - tw);
				retarget = now + 700 + Math.random() * 1500;
			}
			const k = 1 - Math.exp(-dt / 450);
			x += (tx - x) * k;
			w += (tw - w) * k;
			seg.style.width = `${(w * 100).toFixed(2)}%`;
			seg.style.transform = `translateX(${((x / w) * 100).toFixed(2)}%)`;
		}
		requestAnimationFrame(frame);
	};
	requestAnimationFrame(frame);
}
