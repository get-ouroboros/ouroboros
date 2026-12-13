// Keep the layout above mobile on-screen keyboards.
// Chromium/Firefox honour `interactive-widget=resizes-content` (index.html) and shrink the layout viewport,
// so 100dvh already fits. iOS Safari (WebKit) instead overlays the keyboard on the layout viewport and pans
// the visual viewport to reveal the caret, on focus and again on keystrokes. Scrolling that pan back makes
// WebKit pan again (a flicker per typed character), so instead the body follows the visual viewport: it is
// sized to it and offset to wherever WebKit has panned (global.css), and fixed elements add the same offset.
//
// Variables (all unset while no keyboard covers the page):
//   --viewport-height  visual viewport height
//   --viewport-top     visual viewport top in document coordinates (offsets the body)
//   --viewport-offset  visual viewport top relative to the layout viewport (offsets position: fixed elements)
//   --keyboard-inset   how much of the layout viewport's bottom the keyboard covers (bottom of fixed elements)
const VARS = ["--viewport-height", "--viewport-top", "--viewport-offset", "--keyboard-inset"] as const;

/** The visual viewport fields keyboardVars reads. */
export type ViewportBox = Pick<VisualViewport, "height" | "offsetTop" | "pageTop" | "scale">;

/**
 * The CSS variables (in VARS order, px) that keep the page inside the visual viewport, given the layout viewport's
 * height; null when no keyboard covers it (or a pinch-zoom shrank the visual viewport instead). The offsets are
 * clamped to the room the keyboard leaves, so rubber-band overscroll or a frame where the keyboard shrinks before
 * WebKit re-pans never pushes the body past the layout viewport (which would let the page scroll further).
 */
export function keyboardVars(layout: number, vv: ViewportBox): number[] | null {
	const room = layout - vv.height;
	if (vv.scale >= 1.01 || room <= 1) return null;
	const clamp = (v: number) => Math.min(room, Math.max(0, v));
	const offset = clamp(vv.offsetTop);
	return [vv.height, clamp(vv.pageTop), offset, room - offset];
}

/** Whether the covered part is tall enough to be a keyboard (rather than, say, an accessory bar alone). */
export const keyboardOpen = (layout: number, vv: ViewportBox) => keyboardVars(layout, vv) !== null && layout - vv.height > 120;

export function trackKeyboard(): void {
	const vv = window.visualViewport;
	if (!vv) return;
	const root = document.documentElement;
	let frame = 0;
	let shown = "";
	const update = () => {
		frame = 0;
		const layout = window.innerHeight;
		const values = keyboardVars(layout, vv);
		if (values) {
			const key = values.map((v) => Math.round(v)).join();
			// skip identical writes so the per-keystroke caret reveals don't restyle the page
			if (key !== shown) {
				shown = key;
				values.forEach((v, i) => root.style.setProperty(VARS[i]!, `${v}px`));
			}
		} else {
			if (shown) {
				shown = "";
				for (const name of VARS) root.style.removeProperty(name);
			}
			// the keyboard is gone: drop whatever scroll WebKit left behind
			if (window.scrollY !== 0) window.scrollTo(0, 0);
		}
		root.classList.toggle("keyboard-open", keyboardOpen(layout, vv));
	};
	const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
	vv.addEventListener("resize", schedule);
	vv.addEventListener("scroll", schedule);
	window.addEventListener("scroll", schedule, { passive: true });
	// WebKit sometimes skips the final visualViewport event of the keyboard animation (notably when focus moves
	// between fields or the keyboard opens for a programmatic focus), leaving a stale size: re-measure as it settles.
	// One batch at a time: moving between fields fires focusout and focusin back to back.
	let timers: ReturnType<typeof setTimeout>[] = [];
	const settle = (reveal?: HTMLElement) => {
		for (const t of timers) clearTimeout(t);
		timers = [0, 100, 300, 600].map((ms) => setTimeout(schedule, ms));
		// keep the focused field visible once the body has shrunk, unless focus has moved on by then
		if (reveal) timers.push(setTimeout(() => { if (document.activeElement === reveal) reveal.scrollIntoView({ block: "nearest" }); }, 350));
	};
	document.addEventListener("focusout", () => settle());
	document.addEventListener("focusin", (e) => {
		const el = e.target as HTMLElement;
		settle(el.matches?.("textarea, input, [contenteditable]") ? el : undefined);
	});
	update();
}
