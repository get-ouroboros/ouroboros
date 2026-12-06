// Smooth reveal of streamed assistant text: deltas are buffered and shown a few characters per frame,
// with the newest characters fading in. The markdown is re-rendered from the revealed prefix each frame.

import { NO_SUGGESTIONS } from "@get-ouroboros/ouroboros-protocol";
import { el, icon } from "./dom.ts";
import { renderRich } from "./markdown.ts";
import css from "./transcript.module.css";

/** How long a freshly revealed run of characters takes to fade in. */
const FADE_MS = 560;
/** The reveal catches up with the buffer in about this long, however far behind it is. */
const CATCH_UP_MS = 3200;
/** Slowest reveal, in characters per second, so short replies still read as typing. */
const MIN_RATE = 10;

interface StreamState {
	text: string;
	shown: number;
	/** Recently revealed runs, oldest first: [length, time revealed]. */
	fresh: [number, number][];
	/** Shown as trimmed plain text (thinking traces) rather than rendered markdown. */
	plain: boolean;
}

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const streams = new WeakMap<HTMLElement, StreamState>();
const active = new Set<HTMLElement>();
let frame = 0;
let lastTime = 0;
let onFrame: () => void = () => {};

/** The full raw (markdown) text streamed into a block so far if it is a streamed block, else its text content. */
export function streamedText(block: HTMLElement): string {
	return streams.get(block)?.text ?? block.textContent ?? "";
}

/** Called after each frame that changed something (the transcript uses it to keep the log scrolled). */
export function onStreamFrame(fn: () => void) {
	onFrame = fn;
}

/** Append text to a block. With instant (history replay, reduced motion) it is shown on the next frame, unanimated.
 * With plain, the block shows the text trimmed and unrendered (a thinking trace) instead of as markdown. */
export function streamText(block: HTMLElement, text: string, instant = false, plain = false) {
	let st = streams.get(block);
	if (!st) streams.set(block, (st = { text: "", shown: 0, fresh: [], plain }));
	st.text += text;
	if (instant || reduceMotion.matches) st.shown = st.text.length;
	active.add(block);
	if (!frame) {
		lastTime = performance.now();
		frame = requestAnimationFrame(tick);
	}
}

function tick(now: number) {
	const dt = Math.min(64, now - lastTime);
	lastTime = now;
	for (const b of active) {
		const st = streams.get(b)!;
		const text = st.text;
		const backlog = text.length - st.shown;
		if (backlog > 0) {
			let n = Math.max(1, Math.ceil(Math.max(backlog * (dt / CATCH_UP_MS), (MIN_RATE * dt) / 1000)));
			// End on a word boundary when one is close, so words appear whole.
			const end = Math.min(text.length, st.shown + n);
			const space = text.slice(end, end + 12).search(/\s/);
			if (space >= 0 && end < text.length) n += space;
			const start = st.shown;
			st.shown = Math.min(text.length, start + n);
			if (!reduceMotion.matches) st.fresh.push([st.shown - start, now]);
		}
		while (st.fresh.length && now - st.fresh[0]![1] >= FADE_MS) st.fresh.shift();
		render(b, st, now);
		if (st.shown === text.length && !st.fresh.length) active.delete(b);
	}
	onFrame();
	frame = active.size ? requestAnimationFrame(tick) : 0;
}

/** The reply with markdown emphasis and code markers stripped, to spot a bare NO_SUGGESTIONS. */
function bareReply(text: string): string {
	return text.replace(/[\s*`.]+/g, " ").trim();
}

/** Each recent run with an opacity by its age, newest first. */
function fadeRuns(st: StreamState, now: number) {
	return st.fresh
		.map(([len, at]) => {
			const t = Math.min(1, (now - at) / FADE_MS);
			return { len, opacity: 0.1 + 0.9 * (1 - (1 - t) ** 2) };
		})
		.reverse();
}

function render(b: HTMLElement, st: StreamState, now: number) {
	if (st.plain) return renderPlain(b, st, now);
	const bare = bareReply(st.text);
	if (bare === NO_SUGGESTIONS) {
		// Show the marker as a check and a plain description, unanimated.
		st.shown = st.text.length;
		st.fresh.length = 0;
		const note = el("div", css.noSuggestions);
		note.append(icon("check"), el("span", null, "No suggestions — nothing worth changing."));
		b.replaceChildren(note);
		return;
	}
	// Hold back a reply that may still turn into the bare marker, so it never flashes raw.
	if (bare && NO_SUGGESTIONS.startsWith(bare) && st.text.length < 40) return b.replaceChildren();
	renderRich(b, st.text.slice(0, st.shown));
	// Walk the rendered text backwards, giving each recent run an opacity by its age. Markdown markers
	// make DOM offsets differ slightly from text offsets; near the tail that is harmless.
	const runs = fadeRuns(st, now);
	if (runs.length) fadeTail(b, runs);
}

/** A thinking trace: the revealed prefix trimmed, so no blank line leads or trails it, with the same fading tail. */
function renderPlain(b: HTMLElement, st: StreamState, now: number) {
	const shown = st.text.slice(0, st.shown);
	const text = shown.trim();
	b.textContent = text;
	if (!text) return;
	// Trailing whitespace was trimmed away, so take it off the newest runs before fading the tail.
	let cut = shown.length - shown.trimEnd().length;
	const runs = fadeRuns(st, now).map((r) => {
		const take = Math.min(cut, r.len);
		cut -= take;
		return { ...r, len: r.len - take };
	});
	if (runs.length) fadeTail(b, runs);
}

function fadeTail(root: HTMLElement, runs: { len: number; opacity: number }[]) {
	const nodes: Text[] = [];
	// Not a code block's Run button label, which the tail of a just-closed fence would otherwise fade and split.
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (n) => (n.parentElement?.closest("button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
	while (walk.nextNode()) nodes.push(walk.currentNode as Text);
	let ni = nodes.length - 1;
	for (const run of runs) {
		let left = run.len;
		while (left > 0 && ni >= 0) {
			const node = nodes[ni]!;
			const len = node.data.length;
			if (!len) {
				ni--;
				continue;
			}
			const take = Math.min(left, len);
			const tail = take < len ? node.splitText(len - take) : node;
			if (take === len) ni--; // else the head stays in nodes[ni] for the next run
			const span = document.createElement("span");
			span.style.opacity = run.opacity.toFixed(3);
			tail.replaceWith(span);
			span.append(tail);
			left -= take;
		}
	}
}
