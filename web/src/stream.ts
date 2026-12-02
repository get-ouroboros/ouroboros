// Smooth reveal of streamed assistant text: deltas are buffered and shown a few characters per frame,
// with the newest characters fading in. The markdown is re-rendered from the revealed prefix each frame.

import { renderRich } from "./markdown.ts";

/** How long a freshly revealed run of characters takes to fade in. */
const FADE_MS = 560;
/** The reveal catches up with the buffer in about this long, however far behind it is. */
const CATCH_UP_MS = 1600;
/** Slowest reveal, in characters per second, so short replies still read as typing. */
const MIN_RATE = 18;

interface StreamState {
	text: string;
	shown: number;
	/** Recently revealed runs, oldest first: [length, time revealed]. */
	fresh: [number, number][];
}

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const streams = new WeakMap<HTMLElement, StreamState>();
const active = new Set<HTMLElement>();
let frame = 0;
let lastTime = 0;
let onFrame: () => void = () => {};

/** The full raw (markdown) text streamed into a block so far, if it is a streamed block. */
export function streamedText(block: HTMLElement): string | undefined {
	return streams.get(block)?.text;
}

/** Called after each frame that changed something (the transcript uses it to keep the log scrolled). */
export function onStreamFrame(fn: () => void) {
	onFrame = fn;
}

/** Append text to a block. With instant (history replay, reduced motion) it is shown on the next frame, unanimated. */
export function streamText(block: HTMLElement, text: string, instant = false) {
	let st = streams.get(block);
	if (!st) streams.set(block, (st = { text: "", shown: 0, fresh: [] }));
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

function render(b: HTMLElement, st: StreamState, now: number) {
	renderRich(b, st.text.slice(0, st.shown));
	// Walk the rendered text backwards, giving each recent run an opacity by its age. Markdown markers
	// make DOM offsets differ slightly from text offsets; near the tail that is harmless.
	const runs = st.fresh.map(([len, at]) => {
		const t = Math.min(1, (now - at) / FADE_MS);
		return { len, opacity: 0.1 + 0.9 * (1 - (1 - t) ** 2) };
	});
	if (runs.length) fadeTail(b, runs.toReversed());
}

function fadeTail(root: HTMLElement, runs: { len: number; opacity: number }[]) {
	const nodes: Text[] = [];
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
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
