// One pane per role: header, transcript log, and the composer with its model/effort pickers.

import { type Effort, type Finish, parseAgyEffort, type Role } from "../../src/types.ts";
import { type Attachments, initAttachments } from "./attachments.ts";
import c from "./composer.module.css";
import { flash, isOnline, send } from "./connection.ts";
import { $, cap, el, icon, ui } from "./dom.ts";
import s from "./panes.module.css";
import type { ToolData } from "./transcript.ts";
import { EFFORTS, KIND_LABEL, pref, ROLES, store } from "./store.ts";
import { renderUsage } from "./usage.ts";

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
	/** The id other agents address it by, once its call has reported it. */
	agentId?: string;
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
	/** The model and effort control: a button summarising both that opens a two-step popover. */
	picker: HTMLButtonElement;
	pickerPop: HTMLElement;
	custom: HTMLInputElement;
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
	finish: HTMLSelectElement;
	loopToggle: HTMLButtonElement;
	loopPop: HTMLElement;
	loopSwitch: HTMLInputElement;
	multiCommit: HTMLInputElement;
	multiHelp: HTMLButtonElement;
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
	<div class="${s.progress}" data-q="busy" role="status" hidden>${ouroborosSvg()}<span class="${s.progressLabels}"><span class="${s.progressLabel}">Working</span></span></div>
	<form class="${c.composer}" data-q="form">
		<ul class="${c.cmdMenu}" role="listbox" aria-label="Commands" data-q="menu" hidden></ul>
		<textarea rows="1" aria-label="Message" aria-autocomplete="list" data-q="input"></textarea>
		<div class="${c.bar}" data-q="bar">
			<span class="${c.pickerWrap}">
				<button type="button" class="${c.picker}" data-q="picker" aria-haspopup="dialog" aria-expanded="false"></button>
				<div class="${c.pickerPop}" data-q="pickerPop" role="dialog" aria-label="Model and effort" hidden></div>
			</span>
			<input class="${c.custom} ${ui.mono}" data-q="custom" hidden placeholder="claude:… or agy:… then Enter" aria-label="Custom model spec">
			<span class="${ui.spacer}" data-q="spacer"></span>
			<span class="${c.loopWrap} builder-only">
				<button type="button" class="${c.loopToggle}" data-q="loopToggle" aria-pressed="true" aria-haspopup="dialog" aria-expanded="false" title="When on, your message starts a build followed by review rounds with the simplifier. When off, it is a plain message to the builder."></button>
				<div class="${c.loopPop}" data-q="loopPop" role="dialog" aria-label="Loop settings" hidden>
					<label class="${c.loopRow}"><span>Loop</span><input type="checkbox" class="${c.loopSwitch}" data-q="loopSwitch" role="switch"></label>
					<label class="${c.loopRow}" title="Review rounds after the build"><span>Review rounds</span><input type="number" class="${c.rounds}" min="0" max="20" data-q="rounds"></label>
					<label class="${c.loopRow}" title="How a finished loop delivers its changes"><span>When finished</span><select class="${c.finish}" data-q="finish"><option value="commit">Commit</option><option value="pr">Pull request</option><option value="custom" title="Deliver the changes as your first prompt describes">Custom</option></select></label>
					<div class="${c.loopRow}">
						<label class="${c.loopLabel}"><input type="checkbox" class="${c.loopSwitch}" data-q="multiCommit"><span>Multi-commit</span></label>
						<span class="${c.help}">
							<button type="button" class="${c.helpBtn}" data-q="multiHelp" aria-label="About multi-commit" aria-describedby="multi-commit-tip" aria-expanded="false">?</button>
							<span class="${c.tip}" id="multi-commit-tip" role="tooltip">Make a series of independent, atomic commits, each with a clearly separated concern.</span>
						</span>
					</div>
				</div>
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
		for (const n of root.querySelectorAll("[aria-describedby='multi-commit-tip'], #multi-commit-tip")) {
			if (n.id) n.id = `${role}-multi-commit-tip`;
			else n.setAttribute("aria-describedby", `${role}-multi-commit-tip`);
		}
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
			picker: q("picker"),
			pickerPop: q("pickerPop"),
			custom: q("custom"),
			reset: q("reset"),
			review: q("review"),
			continueLoop: q("continueLoop"),
			usage: q("usage"),
			busy: q("busy"),
			dock: q("dock"),
			rounds: q("rounds"),
			finish: q("finish"),
			loopToggle: q("loopToggle"),
			loopPop: q("loopPop"),
			loopSwitch: q("loopSwitch"),
			multiCommit: q("multiCommit"),
			multiHelp: q("multiHelp"),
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
		initPicker(p);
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
		p.reset.addEventListener("click", () => send({ type: "reset", role }));
	}

	const b = panes.builder;
	b.loopToggle.append(icon("loop"), el("span", null, "Loop"));
	const setLoop = (on: boolean) => {
		loopMode = on;
		loopPref.set(on ? "on" : "off");
		renderPanes();
	};
	const closeLoop = () => {
		b.loopPop.hidden = true;
		b.loopToggle.setAttribute("aria-expanded", "false");
	};
	// Off: a click turns the loop on and shows its settings. On: a click opens the settings; a second click turns it off.
	b.loopToggle.addEventListener("click", () => {
		if (!loopMode) setLoop(true);
		else if (!b.loopPop.hidden) {
			setLoop(false);
			return closeLoop();
		}
		b.loopPop.hidden = false;
		b.loopToggle.setAttribute("aria-expanded", "true");
		b.rounds.focus();
	});
	b.loopSwitch.addEventListener("change", () => setLoop(b.loopSwitch.checked));
	document.addEventListener("pointerdown", (ev) => {
		if (!b.loopPop.hidden && !b.loopToggle.parentElement!.contains(ev.target as Node)) closeLoop();
	});
	b.loopPop.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
		ev.stopPropagation();
		closeLoop();
		b.loopToggle.focus();
	});
	b.review.addEventListener("click", () => send({ type: "loop" }));
	const continueLoop = b.continueLoop;
	continueLoop.addEventListener("click", () => send({ type: "continueLoop" }));
	b.rounds.addEventListener("change", () => send({ type: "setRounds", rounds: Number(b.rounds.value) }));
	b.multiCommit.addEventListener("change", () => send({ type: "setMultiCommit", on: b.multiCommit.checked }));
	// The tooltip shows on hover and focus (CSS); a click pins it open, for touch.
	const setTip = (open: boolean) => b.multiHelp.setAttribute("aria-expanded", String(open));
	b.multiHelp.addEventListener("click", () => setTip(b.multiHelp.getAttribute("aria-expanded") !== "true"));
	b.multiHelp.addEventListener("blur", () => setTip(false));
	b.finish.addEventListener("change", () => send({ type: "setFinish", finish: b.finish.value as Finish }));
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
	b.loopSwitch.checked = loopMode;
	b.rounds.disabled = b.finish.disabled = b.multiCommit.disabled = !loopMode;
	if (!state) {
		for (const role of ROLES) panes[role].input.placeholder = placeholder(role, false);
		return;
	}
	if (document.activeElement !== b.rounds) b.rounds.value = String(state.rounds);
	b.finish.value = state.finish;
	b.multiCommit.checked = state.multiCommit;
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
		if (busy) crawl(p.busy);
		p.root.classList.toggle(s.isBusy, busy);
		// During a loop either pane can stop it, even between turns.
		p.root.classList.toggle("can-stop", busy || state.loop);
		// Queued steers wait for the next loop prompt; "Send now" is for chat turns only.
		p.root.classList.toggle("in-loop", state.loop);
		p.input.placeholder = placeholder(role, busy);
		p.send.disabled = !online || (!busy && state.loop);
		const locked = !online || busy || state.loop;
		p.picker.disabled = p.reset.disabled = locked;
		if (locked) closePicker(p);
		const label = baseLabel(r.spec);
		p.picker.textContent = r.effortSupported && r.effort ? `${label} \u00b7 ${r.effort}` : label;
		p.picker.title = `${r.spec}${r.effortSupported ? `, ${r.effort ?? "default"} effort` : " (no effort setting)"}`;
		renderUsage(p.usage, r.usage);
	}
}

/** "claude-opus-5-5" -> "Opus 5.5": how the SDK names a model it lists under an alias. */
function prettyModel(id: string): string {
	const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
	if (!m) return id;
	return `${cap(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ""}${m[4] ? " (1M)" : ""}`;
}

/** A model spec's display name: the listed name, else a prettified id. */
function modelLabel(spec: string): string {
	const i = spec.indexOf(":");
	const kind = spec.slice(0, i);
	const id = spec.slice(i + 1);
	const m = store.models[kind as keyof typeof store.models]?.find((x) => x.id === id);
	if (m) return m.name || m.id;
	// The SDK lists aliases ("opus") while the session may hold a full id: label it by name, not the raw spec.
	return kind === "claude" ? prettyModel(id) : spec;
}

/** Claude takes a separate effort; agy encodes it as a model id suffix (gemini-4-neon-high). */
const hasEffort = (spec: string) => spec.startsWith("claude:") || !!agyBase(spec);

/** The effort-less base of an agy spec ("agy:gemini-4-neon"), or undefined. */
function agyBase(spec: string): string | undefined {
	if (!spec.startsWith("agy:")) return undefined;
	const parsed = parseAgyEffort(spec.slice(4));
	return parsed && `agy:${parsed.base}`;
}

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
	const name = modelLabel(spec).replace(new RegExp(`[\\s(\\-]*\\b(${EFFORTS.join("|")})\\b\\)?\\s*$`, "i"), "");
	return name && name !== spec ? name : base.slice(4);
}

function closePicker(p: Pane) {
	if (p.pickerPop.hidden) return;
	p.pickerPop.hidden = true;
	p.picker.setAttribute("aria-expanded", "false");
}

/** A popover choice; aria-pressed marks the current one. */
function option(label: string, on: boolean, pick: () => void, cls = c.pickOption): HTMLButtonElement {
	const b = el("button", cls, label);
	b.type = "button";
	b.setAttribute("aria-pressed", String(on));
	b.addEventListener("click", pick);
	return b;
}

/** Step 1 lists models; picking one that takes an effort moves on to step 2, the efforts in a row. */
function initPicker(p: Pane) {
	const pop = p.pickerPop;
	const showEfforts = (spec: string) => {
		const r = store.state?.roles[p.role];
		const base = agyBase(spec);
		const same = base ? agyBase(r?.spec ?? "") === base : r?.spec === spec;
		const current = same && r?.effortSupported ? r.effort : undefined;
		const head = el("div", c.pickHead);
		const back = option("\u2039 Model", false, showModels, `${ui.ghost} ${c.pickBack}`);
		back.removeAttribute("aria-pressed");
		head.append(back, el("span", c.pickTitle, baseLabel(spec)));
		const row = el("div", c.pickEfforts);
		row.setAttribute("role", "group");
		row.setAttribute("aria-label", "Effort");
		for (const e of effortsFor(spec)) {
			row.append(
				option(e, e === current, () => {
					closePicker(p);
					// agy: the effort picks the sibling model id; nothing was sent at step 1.
					if (!base) send({ type: "setEffort", role: p.role, effort: e });
					else if (`${base}-${e}` !== r?.spec) send({ type: "setModel", role: p.role, spec: `${base}-${e}` });
				}, c.pickEffort),
			);
		}
		const step = el("div", `${c.pickStep} ${c.pickStep2}`);
		step.append(head, el("div", c.pickLabel, "Effort"), row);
		pop.replaceChildren(step);
		(row.querySelector<HTMLElement>('[aria-pressed="true"]') ?? row.firstElementChild as HTMLElement | null)?.focus();
	};
	const showModels = () => {
		const current = store.state?.roles[p.role].spec ?? "";
		const step = el("div", c.pickStep);
		let found = false;
		const currentBase = agyBase(current);
		const pick = (spec: string) => () => {
			if (spec !== current && !agyBase(spec)) send({ type: "setModel", role: p.role, spec });
			if (hasEffort(spec)) showEfforts(spec);
			else closePicker(p);
		};
		for (const [kind, list] of Object.entries(store.models)) {
			step.append(el("div", c.pickLabel, KIND_LABEL[kind] ?? kind));
			const bases = new Set<string>();
			for (const m of list ?? []) {
				const spec = `${kind}:${m.id}`;
				// agy siblings that differ only in effort share one entry; step 2 picks the suffix.
				const base = agyBase(spec);
				if (base && bases.has(base)) continue;
				if (base) bases.add(base);
				const on = base ? base === currentBase : spec === current;
				found ||= on;
				step.append(option(base ? baseLabel(spec) : m.name || m.id, on, pick(base && base === currentBase ? current : spec)));
			}
		}
		if (!found && current) step.append(option(baseLabel(current), true, pick(current)));
		step.append(
			option("Custom spec\u2026", false, () => {
				closePicker(p);
				p.custom.hidden = false;
				p.custom.focus();
			}, `${c.pickOption} ${c.pickCustom}`),
		);
		pop.replaceChildren(step);
		(step.querySelector<HTMLElement>('[aria-pressed="true"]') ?? step.querySelector<HTMLElement>("button"))?.focus();
	};
	p.picker.addEventListener("click", () => {
		if (!pop.hidden) return closePicker(p);
		pop.hidden = false;
		p.picker.setAttribute("aria-expanded", "true");
		p.custom.hidden = true;
		showModels();
	});
	document.addEventListener("pointerdown", (ev) => {
		if (!pop.hidden && !p.picker.parentElement!.contains(ev.target as Node)) closePicker(p);
	});
	pop.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
		ev.stopPropagation();
		closePicker(p);
		p.picker.focus();
	});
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
	let segs = "";
	for (let i = 1; i <= SNAKE_SEGS; i++) {
		const k = i / SNAKE_SEGS; // segments thicken and brighten toward the head
		segs += `<line stroke-width="${(0.6 + 1.7 * k * k).toFixed(2)}" stroke-opacity="${(0.25 + 0.75 * k).toFixed(2)}"></line>`;
	}
	return `<svg class="${s.ouroboros}" viewBox="0 0 28 14" width="28" height="14" aria-hidden="true" focusable="false"><polyline class="${s.ouroTrack}" points="${pts.join(" ")}"></polyline><g class="${s.ouroSnake}">${segs}<circle r="1.3"></circle></g></svg>`;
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
	const draw = (head: number) => {
		const tail = head - SNAKE_LEN;
		let prev = lemniscate(tail);
		lines.forEach((ln, i) => {
			const pt = lemniscate(tail + (SNAKE_LEN * (i + 1)) / SNAKE_SEGS);
			ln.setAttribute("x1", prev[0].toFixed(2));
			ln.setAttribute("y1", prev[1].toFixed(2));
			ln.setAttribute("x2", pt[0].toFixed(2));
			ln.setAttribute("y2", pt[1].toFixed(2));
			prev = pt;
		});
		dot.setAttribute("cx", prev[0].toFixed(2));
		dot.setAttribute("cy", prev[1].toFixed(2));
	};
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
