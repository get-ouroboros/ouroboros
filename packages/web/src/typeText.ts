// Types text over into an element: erase the tail that differs from the new text, then type the rest. The page heading
// and the sidebar's session names use it when a title changes live.

/** Milliseconds per erased and per typed character. */
const ERASE_MS = 22;
const TYPE_MS = 50;

/** Text typed into an element, toward the last text set. */
export type Typer = {
	/** Moves toward `text`: typed when `animate` (and the tab is shown and motion isn't reduced), else shown at once.
	 *  Setting the text it is already typing toward, animated, keeps that typing at its pace; unanimated, finishes it. */
	set(text: string, animate: boolean): void;
	/** Shows the text in `el` instead (one replacing the old element on a re-render), carrying on any typing there. */
	attach(el: HTMLElement): void;
	/** Shows the text it is typing toward at once. */
	finish(): void;
};

/** The typers with typing in progress. */
const typing = new Set<Typer>();

/** Finishes every typing in progress. */
export function finishTyping() {
	for (const t of typing) t.finish();
}

// Timers crawl in a hidden tab: finish typing when it is left, so coming back doesn't type stale text.
globalThis.document?.addEventListener?.("visibilitychange", () => {
	if (document.hidden) finishTyping();
});

/** A typer showing `text` in `el` (nothing until attached). */
export function createTyper(text: string, el?: HTMLElement): Typer {
	let shown = text;
	let target = text;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const show = (s: string) => {
		shown = s;
		if (el) el.textContent = s;
	};
	const stop = () => {
		clearTimeout(timer);
		timer = undefined;
		typing.delete(typer);
	};
	const step = () => {
		if (shown === target) return stop();
		const erase = !target.startsWith(shown);
		show(erase ? shown.slice(0, -1) : target.slice(0, shown.length + 1));
		timer = setTimeout(step, erase ? ERASE_MS : TYPE_MS);
	};
	const typer: Typer = {
		set(next, animate) {
			const instant = !animate || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
			// The same text again keeps any typing toward it going, unless it should now show at once.
			if (next === target && (!instant || shown === target)) return;
			target = next;
			stop();
			if (instant) return show(next);
			typing.add(typer);
			step();
		},
		attach(next) {
			el = next;
			show(shown);
		},
		finish() {
			stop();
			show(target);
		},
	};
	show(text);
	return typer;
}
