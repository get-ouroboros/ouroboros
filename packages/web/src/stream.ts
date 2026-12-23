// Smooth reveal of streamed assistant text: deltas are buffered and shown a few characters per frame,
// with the newest characters fading in. The markdown is re-rendered from the revealed prefix each frame.

import { atomicLength, renderRich } from "./markdown.ts";

/** How long a freshly revealed run of characters takes to fade in. */
const FADE_MS = 900;
/** Time constant of the catch-up: when behind, the reveal shows backlog / CATCH_UP_MS of the backlog per ms, so
 * against a fast stream it settles about this far behind the buffer. */
const CATCH_UP_MS = 2000;
/** Base typing speed in characters per second, used when the reveal has caught up with the buffer. */
const MIN_RATE = 90;

interface StreamState {
	text: string;
	shown: number;
	/** Fractional characters earned but not yet revealed; word snapping borrows from it. */
	budget: number;
	/** Recently revealed runs, oldest first: [length, time revealed]. */
	fresh: [number, number][];
	/** Shown as trimmed plain text (thinking traces) rather than rendered markdown. */
	plain: boolean;
	intercept?: Intercept;
}

/** Looks at a markdown block's whole text so far before each render: an element shows instead of the text
 * (unanimated, and the reveal ends), "hold" shows nothing yet, and undefined renders the text as usual. */
export type Intercept = (text: string) => HTMLElement | "hold" | undefined;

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

/** Finishes a block's reveal: its text shown in full, its fades done. */
function settle(st: StreamState) {
	st.shown = st.text.length;
	st.budget = 0;
	st.fresh.length = 0;
}

// Frames stop while the tab is hidden; finish what was revealing then, so coming back doesn't replay stale text.
document.addEventListener("visibilitychange", () => {
	if (document.hidden) for (const b of active) settle(streams.get(b)!);
});

/** Append text to a block. With instant (history replay, reduced motion, a hidden tab) it is shown on the next frame, unanimated.
 * With plain, the block shows the text trimmed and unrendered (a thinking trace) instead of as markdown.
 * The block's first call fixes plain and intercept for the rest of its stream. */
export function streamText(block: HTMLElement, text: string, instant = false, plain = false, intercept?: Intercept) {
	let st = streams.get(block);
	if (!st) streams.set(block, (st = { text: "", shown: 0, budget: 0, fresh: [], plain, intercept }));
	st.text += text;
	if (instant || reduceMotion.matches || document.hidden) settle(st);
	active.add(block);
	if (!frame) {
		lastTime = performance.now();
		frame = requestAnimationFrame(tick);
	}
}

function tick(now: number) {
	const dt = Math.max(0, Math.min(64, now - lastTime));
	lastTime = now;
	for (const b of active) {
		const st = streams.get(b)!;
		const text = st.text;
		const backlog = text.length - st.shown;
		if (backlog > 0) {
			st.budget += Math.max((backlog * dt) / CATCH_UP_MS, (MIN_RATE * dt) / 1000);
			if (st.budget >= 1) {
				let n = Math.floor(st.budget);
				// End on a word boundary when one is close, so words appear whole.
				const end = Math.min(text.length, st.shown + n);
				const space = text.slice(end, end + 12).search(/\s/);
				if (space >= 0 && end < text.length) n += space;
				const start = st.shown;
				st.shown = Math.min(text.length, start + n);
				st.budget -= st.shown - start;
				if (!reduceMotion.matches) st.fresh.push([st.shown - start, now]);
			}
		}
		if (st.shown === text.length) st.budget = 0;
		while (st.fresh.length && now - st.fresh[0]![1] >= FADE_MS) st.fresh.shift();
		render(b, st, now);
		if (st.shown === text.length && !st.fresh.length) active.delete(b);
	}
	onFrame();
	frame = active.size ? requestAnimationFrame(tick) : 0;
}

/** Each recent run with an opacity by its age, newest first. */
function fadeRuns(st: StreamState, now: number) {
	return st.fresh
		.map(([len, at]) => {
			const t = Math.min(1, (now - at) / FADE_MS);
			return { len, opacity: 0.1 + 0.9 * (1 - (1 - t) ** 2) };
		})
		.toReversed();
}

function render(b: HTMLElement, st: StreamState, now: number) {
	if (st.plain) return renderPlain(b, st, now);
	const over = st.intercept?.(st.text);
	if (over === "hold") return b.replaceChildren();
	if (over) {
		st.shown = st.text.length;
		st.fresh.length = 0;
		b.replaceChildren(over);
		return;
	}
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
	// The text nodes, and each formula as a whole: a span inside `<math>` would break it.
	const nodes: Node[] = [];
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (n) => {
		// Nor a code block's Run button label, which the tail of a just-closed fence would otherwise fade and split.
		if (atomicLength(n.parentNode!) !== undefined || n.nodeName === "BUTTON") return NodeFilter.FILTER_REJECT;
		return n.nodeType === 3 || atomicLength(n) !== undefined ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
	});
	while (walk.nextNode()) nodes.push(walk.currentNode);
	let ni = nodes.length - 1;
	let over = 0; // characters of older runs already faded as part of a formula
	for (const run of runs) {
		let left = run.len - over;
		while (left > 0 && ni >= 0) {
			const source = atomicLength(nodes[ni]!);
			if (source !== undefined) {
				(nodes[ni--] as HTMLElement).style.opacity = run.opacity.toFixed(3);
				left -= source;
				continue;
			}
			const node = nodes[ni] as Text;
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
		over = Math.max(0, -left);
	}
}
