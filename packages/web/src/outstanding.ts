// The "Outstanding questions" block ("decision inbox"): each question agents queued with submit_question, with who
// asked. Answers are held here and sent together once every live question is settled (answered, kept or withdrawn).

import type { OutstandingQuestion, Role } from "@get-ouroboros/ouroboros-protocol";
import { confirmKeys } from "./confirmKeys.ts";
import { autoFocus, el } from "./dom.ts";
import { renderRich } from "./markdown.ts";
import css from "./outstanding.module.css";

/** The first line of the message that carries the user's answers (the reviewer's reply to it gets a "Send to builder" button). */
export const ANSWERS_HEAD = "Answers to your outstanding question";
/** Cmd+Enter (Ctrl+Enter off the Mac) in an answer sends it. */
const SEND_KEYS = confirmKeys(navigator.platform);
const SHOWN = 3;
const FOLD_MS = 1100;
const COUNT = new Intl.NumberFormat();

/** What the block needs from the app, so this module imports neither the panes nor the connection. */
export type OutstandingDeps = {
	/** Sends the answers to the role; false when it can't be sent right now. */
	sendAnswers(role: Role, text: string): boolean;
	/** Resolves the block on the server (answered or dismissed); false when it can't be sent right now. */
	resolve(answered: boolean): boolean;
	flash(text: string): void;
	/** How long a settled row shows its confirmation before it folds away (tests shorten it). */
	foldMs?: number;
};

type Resolution = { kind: "answered"; answer: string } | { kind: "kept" } | { kind: "withdrawn" };
type RowState = { kind: "open"; collapsed: boolean } | { kind: "settling"; resolution: Resolution; timer: ReturnType<typeof setTimeout> } | { kind: "gone"; resolution: Resolution };
type Row = { q: OutstandingQuestion; root: HTMLElement; item: HTMLElement; body: HTMLElement; actions: HTMLElement; state: RowState };
type Block = {
	role: Role;
	id?: string;
	box: HTMLElement;
	head: HTMLElement;
	headKey: string;
	dismiss: HTMLButtonElement;
	empty: HTMLElement;
	rows: Row[];
	/** active: taking answers; dismissing: the dismissal went out, the answers no longer count; resolved: finished. */
	state: "active" | "dismissing" | "resolved";
	deps: OutstandingDeps;
};
/** Per-block state, so the resolve/withdraw handlers (which only get the box) can reach it. */
const blocks = new WeakMap<HTMLElement, Block>();

/** The message text for the answers of the given (question, answer) pairs. */
export function answersText(pairs: { question: string; answer: string }[]): string {
	const parts = pairs.map((p) => `> ${p.question.replace(/\n/g, "\n> ")}\n\n${p.answer}`);
	return `${ANSWERS_HEAD}${parts.length === 1 ? "" : "s"}:\n\n${parts.join("\n\n")}`;
}

const resolutionOf = (r: Row): Resolution | undefined => (r.state.kind === "open" ? undefined : r.state.resolution);
const isGone = (r: Row) => r.state.kind === "gone";

function svg(parts: [string, Record<string, string>][]): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const s = document.createElementNS(ns, "svg");
	s.setAttribute("viewBox", "0 0 16 16");
	s.setAttribute("aria-hidden", "true");
	for (const [tag, attrs] of parts) {
		const n = s.appendChild(document.createElementNS(ns, tag));
		for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
	}
	return s;
}

/** The header glyph: an amber alert triangle, a green check-circle or a muted cross-circle (the mark is cut out in the card colour). */
function glyph(kind: "alert" | "ok" | "muted"): SVGSVGElement {
	const cut = { class: css.outCut ?? "", fill: "none", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" };
	const s =
		kind === "alert"
			? svg([
					["path", { d: "M8 1.8 14.6 13.4H1.4Z", fill: "currentColor", stroke: "currentColor", "stroke-width": "1.6", "stroke-linejoin": "round" }],
					["path", { d: "M8 6v3.2", ...cut }],
					["circle", { cx: "8", cy: "11.5", r: "0.5", ...cut }],
				])
			: kind === "ok"
				? svg([
						["circle", { cx: "8", cy: "8", r: "7", fill: "currentColor" }],
						["path", { d: "m5 8.2 2 2 3.8-4", ...cut }],
					])
				: svg([
						["circle", { cx: "8", cy: "8", r: "7", fill: "currentColor" }],
						["path", { d: "m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4", ...cut }],
					]);
	s.classList.add(css.outGlyph!, kind === "alert" ? css.outAlert! : kind === "ok" ? css.outOk! : css.outMuted!);
	return s;
}

function checkIcon(): SVGSVGElement {
	const s = svg([["path", { d: "m3.5 8.4 3 3 6-6.4", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" }]]);
	s.classList.add(css.outPillIcon!);
	return s;
}

function setHead(b: Block, kind: "alert" | "ok" | "muted", text: string) {
	const key = `${kind}|${text}`;
	if (b.headKey === key) return;
	b.headKey = key;
	b.head.children[0]!.replaceWith(glyph(kind));
	b.head.children[1]!.replaceWith(el("span", css.outHeadText, text));
}

function refreshHead(b: Block) {
	if (b.state === "resolved") return;
	const n = b.rows.filter((r) => !isGone(r)).length;
	if (n) setHead(b, "alert", `${COUNT.format(n)} ${n === 1 ? "needs" : "need"} your input`);
	else setHead(b, "ok", "All caught up");
}

function openRow(r: Row) {
	if (r.state.kind !== "open" || !r.state.collapsed) return;
	r.state = { kind: "open", collapsed: false };
	r.item.classList.add(css.outOpen!);
	r.body.inert = false;
}

function hideRow(r: Row) {
	r.root.classList.add(css.outGone!);
	r.root.inert = true;
}

/** Moves a row to its settled state and arms the timer that folds it away (at once when `now`). */
function settleRow(b: Block, r: Row, resolution: Resolution, now = false) {
	if (r.state.kind === "settling") clearTimeout(r.state.timer);
	if (now) return foldRow(b, r, resolution);
	r.state = { kind: "settling", resolution, timer: setTimeout(() => foldRow(b, r, resolution), b.deps.foldMs ?? FOLD_MS) };
}

/** Folds a settled row away, opens the next folded one (when this one was open) and, when none is left, finishes the block. */
function foldRow(b: Block, r: Row, resolution: Resolution) {
	// A block that left the page (session switch, rewind, clear) must not send anything; a dismissed one is done with its answers.
	if (r.state.kind === "gone" || b.state !== "active" || !b.box.isConnected) return;
	const wasOpen = r.state.kind === "settling" || (r.state.kind === "open" && !r.state.collapsed);
	if (r.state.kind === "settling") clearTimeout(r.state.timer);
	r.state = { kind: "gone", resolution };
	hideRow(r);
	if (wasOpen) {
		const next = b.rows.find((x) => x.state.kind === "open" && x.state.collapsed);
		if (next) openRow(next);
	}
	refreshHead(b);
	if (b.rows.every(isGone)) finish(b);
}

/** Every question is settled: tell the agent what was answered and resolve the block. */
function finish(b: Block) {
	b.box.classList.add(css.outDone!);
	b.dismiss.hidden = true;
	const answers = b.rows.flatMap((r) => {
		const x = resolutionOf(r);
		return x?.kind === "answered" ? [{ question: r.q.question, answer: x.answer }] : [];
	});
	if (b.rows.every((r) => resolutionOf(r)?.kind === "withdrawn")) {
		// The agent withdrew every question: nothing to send or resolve on the server.
		b.state = "resolved";
		setHead(b, "muted", "Withdrawn");
		b.empty.textContent = "The agent withdrew these questions.";
		return;
	}
	if (answers.length && !b.deps.sendAnswers(b.role, answersText(answers))) return reopen(b);
	// An older block has no id to resolve on the server: collapse it here only.
	if (!b.id) return resolveOutstandingBlock(b.box, true);
	if (!b.deps.resolve(true)) reopen(b);
}

/** Sending failed: undo the answered state of the rows so the user can retry. */
function reopen(b: Block) {
	b.deps.flash("Can't send right now.");
	for (const r of b.rows) {
		const x = resolutionOf(r);
		if (!x || x.kind === "withdrawn") continue;
		r.state = { kind: "open", collapsed: false };
		r.root.classList.remove(css.outGone!);
		r.root.inert = false;
		r.item.classList.add(css.outOpen!);
		r.body.inert = false;
		actions(b, r);
	}
	b.box.classList.remove(css.outDone!);
	b.dismiss.hidden = false;
	refreshHead(b);
}

function settle(b: Block, r: Row, resolution: Resolution) {
	if (r.state.kind !== "open" || b.state !== "active") return;
	const shown = resolution.kind === "answered" ? resolution.answer : r.q.assumption ? `Keeping: ${r.q.assumption}` : "Skipped";
	const pill = el("div", css.outPill);
	pill.setAttribute("role", "status");
	pill.append(checkIcon(), el("span", css.outPillText, shown));
	r.actions.replaceChildren(pill);
	settleRow(b, r, resolution);
}

function button(text: string, kind: "primary" | "light", onclick: () => void, title?: string): HTMLButtonElement {
	const btn = el("button", `${css.outBtn} ${kind === "primary" ? css.outPrimary : css.outLight}`, text);
	btn.type = "button";
	if (title) btn.title = title;
	btn.onclick = onclick;
	return btn;
}

/** The row's action buttons: the assumption (else the first option) as the primary one, the other options, "Other…" and, without an assumption, "Skip". */
function actions(b: Block, r: Row) {
	const q = r.q;
	const opts = q.options ?? [];
	const keep = () => settle(b, r, { kind: "kept" });
	const answer = (a: string) => settle(b, r, { kind: "answered", answer: a });
	const buttons: HTMLElement[] = [];
	let rest = opts;
	if (q.assumption) buttons.push(button(q.assumption, "primary", keep, "Keep the agent's assumption: it is told nothing"));
	else if (opts.length) {
		rest = opts.slice(1);
		buttons.push(button(opts[0]!, "primary", () => answer(opts[0]!)));
	} else buttons.push(button("Skip", "primary", keep, "Leave this to the agent's assumption: it is told nothing"));
	for (const o of rest) buttons.push(button(o, "light", () => answer(o)));
	buttons.push(
		button("Other…", "light", () => {
			const ta = el("textarea", css.outAnswer);
			ta.rows = 1;
			ta.placeholder = "Your answer";
			ta.setAttribute("aria-label", `Answer to: ${q.question}`);
			const submit = () => {
				const t = ta.value.trim();
				if (t) answer(t);
			};
			// Plain Enter adds a line; the shortcut sends (its auto-repeat is swallowed, not sent twice).
			ta.onkeydown = (ev) => {
				const k = SEND_KEYS.keyDown(ev);
				if (k !== "ok" && k !== "ignore") return;
				ev.preventDefault();
				if (k === "ok") submit();
			};
			const ok = button("Answer", "primary", submit, `Send this answer (${SEND_KEYS.okHint})`);
			ok.setAttribute("aria-keyshortcuts", SEND_KEYS.okKeys);
			r.actions.replaceChildren(ta, ok, button("Cancel", "light", () => actions(b, r)));
			autoFocus(ta);
		}),
	);
	if (!q.assumption && opts.length) buttons.push(button("Skip", "light", keep, "Leave this to the agent's assumption: it is told nothing"));
	r.actions.replaceChildren(...buttons);
}

/** Builds the block. `id` names it on the server (`outstanding-<id>`); an older block has none and resolves locally. */
export function outstandingQuestions(role: Role, qs: OutstandingQuestion[], id: string | undefined, deps: OutstandingDeps): HTMLElement {
	const box = el("section", css.outstanding);
	if (id) box.id = `outstanding-${id}`;
	const head = box.appendChild(el("div", css.outHead));
	head.setAttribute("aria-live", "polite");
	head.append(el("span"), el("span"));
	const dismiss = head.appendChild(el("button", css.outDismiss, "Dismiss"));
	dismiss.type = "button";
	dismiss.title = "Close these questions without answering";
	const empty = el("div", css.outEmpty, "Nothing waiting on you – new decisions show up here.");
	const b: Block = { role, id, box, head, headKey: "", dismiss, empty, rows: [], state: "active", deps };
	blocks.set(box, b);
	qs.forEach((q, i) => {
		const root = box.appendChild(el("div", css.outRow));
		const item = root.appendChild(el("div", css.outRowInner)).appendChild(el("div", css.outItem));
		if (q.id) root.dataset.qid = q.id;
		const collapsed = i >= SHOWN;
		const body = el("div", css.outBody);
		const content = body.appendChild(el("div", css.outBodyInner)).appendChild(el("div", css.outContent));
		renderRich(content.appendChild(el("div", css.outTitle)), q.question);
		const detail = content.appendChild(el("div", css.outDetail));
		if (q.context) renderRich(detail.appendChild(el("div", null)), q.context);
		detail.append(el("div", css.outWho, `Asked by ${q.subagent ? `${q.subagent} (subagent of the ${q.role})` : `the ${q.role}`}`));
		const acts = content.appendChild(el("div", css.outActions));
		const r: Row = { q, root, item, body, actions: acts, state: { kind: "open", collapsed } };
		if (collapsed) {
			const toggle = el("button", css.outToggle, q.question);
			toggle.type = "button";
			toggle.title = q.question;
			toggle.onclick = () => {
				openRow(r);
				autoFocus(r.actions.querySelector("button"));
			};
			item.append(toggle);
			body.inert = true;
		} else item.classList.add(css.outOpen!);
		item.append(body);
		b.rows.push(r);
		actions(b, r);
	});
	box.append(empty);
	dismiss.onclick = () => {
		// An older block has no id to resolve on the server: collapse it here only.
		if (!id) return resolveOutstandingBlock(box, false);
		if (b.state !== "active" || !deps.resolve(false)) return;
		// From here no answer goes out: a pending fold must not send them nor a conflicting "answered".
		b.state = "dismissing";
		for (const r of b.rows) if (r.state.kind === "settling") clearTimeout(r.state.timer);
		for (const f of box.querySelectorAll<HTMLTextAreaElement | HTMLButtonElement>("textarea, button")) f.disabled = true;
	};
	refreshHead(b);
	return box;
}

/** Show a block as answered or dismissed: every row folds away and the controls go. Also called on replay, when no row was answered here. */
export function resolveOutstandingBlock(box: HTMLElement, ok: boolean) {
	const b = blocks.get(box);
	if (!b) return;
	b.state = "resolved";
	b.box.classList.add(css.outDone!);
	for (const r of b.rows) {
		if (r.state.kind === "settling") clearTimeout(r.state.timer);
		r.state = { kind: "gone", resolution: resolutionOf(r) ?? { kind: "kept" } };
		hideRow(r);
	}
	for (const f of box.querySelectorAll<HTMLTextAreaElement | HTMLButtonElement>("textarea, button")) f.disabled = true;
	b.dismiss.hidden = true;
	setHead(b, ok ? "ok" : "muted", ok ? "Answered" : "Dismissed");
	b.empty.textContent = ok ? "Your answers were sent." : "Closed without answering.";
}

/** The agent withdrew a question of the block: mute it, then fold it away like an answered one (at once when replaying). */
export function withdrawOutstandingQuestion(box: HTMLElement, qid: string, opts: { replaying?: boolean } = {}) {
	const b = blocks.get(box);
	const r = b?.rows.find((x) => x.q.id === qid);
	if (!b || !r || b.state !== "active" || resolutionOf(r)?.kind === "withdrawn") return;
	// A row that already folded away only drops its answer: it is not sent once the rest are settled.
	if (r.state.kind === "gone") {
		r.state = { kind: "gone", resolution: { kind: "withdrawn" } };
		return;
	}
	const collapsed = r.state.kind === "open" && r.state.collapsed;
	r.item.classList.add(css.outWithdrawnRow!);
	r.actions.replaceChildren(el("div", css.outWithdrawn, "Withdrawn by the agent"));
	settleRow(b, r, { kind: "withdrawn" }, collapsed || !!opts.replaying);
}
