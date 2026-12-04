// Keep the layout above mobile on-screen keyboards.
// Chromium/Firefox honour `interactive-widget=resizes-content` (index.html) and shrink the layout viewport,
// so 100dvh already fits. iOS Safari instead overlays the keyboard and scrolls the page; there we size
// the body to the visual viewport and undo the scroll so the composer sits just above the keyboard.
export function trackKeyboard(): void {
	const vv = window.visualViewport;
	if (!vv) return;
	const root = document.documentElement;
	let frame = 0;
	const update = () => {
		frame = 0;
		// only override when the keyboard actually covers part of the layout viewport
		// (ignore pinch-zoom, which also shrinks the visual viewport)
		const covered = vv.scale < 1.01 && window.innerHeight - vv.height > 1;
		if (covered) {
			root.style.setProperty("--viewport-height", `${vv.height}px`);
			root.style.setProperty("--keyboard-inset", `${window.innerHeight - vv.height}px`);
		}
		else {
			root.style.removeProperty("--viewport-height");
			root.style.removeProperty("--keyboard-inset");
		}
		root.classList.toggle("keyboard-open", covered && window.innerHeight - vv.height > 120);
		if (window.scrollY !== 0) window.scrollTo(0, 0);
	};
	const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
	vv.addEventListener("resize", schedule);
	vv.addEventListener("scroll", schedule);
	// keep the focused field visible once the body has shrunk
	document.addEventListener("focusin", (e) => {
		const el = e.target as HTMLElement;
		if (!el.matches?.("textarea, input, [contenteditable]")) return;
		setTimeout(() => el.scrollIntoView({ block: "nearest" }), 300);
	});
	update();
}
