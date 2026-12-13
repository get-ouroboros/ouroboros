// Gets the terminal panel out of the way of another text field: on a touch-first device as soon as one takes focus (the
// on-screen keyboard is about to open and the panel would crowd it), elsewhere only when the panel actually covers it.

type Rect = Pick<DOMRect, "top" | "bottom" | "left" | "right">;
type Viewport = { top: number; bottom: number };

/** Input types that take typed text (and so open an on-screen keyboard); buttons, checkboxes, ranges and files don't. */
const TEXT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);

/** A field the user types into: a textarea, a contenteditable element, or a text-like input. */
export function isTextField(target: EventTarget | null): target is HTMLElement {
	if (!(target instanceof HTMLElement)) return false;
	if (target instanceof HTMLTextAreaElement) return !target.readOnly;
	if (target instanceof HTMLInputElement) return TEXT_TYPES.has(target.type) && !target.readOnly;
	return target.isContentEditable;
}

/**
 * Whether the panel hides the field: it paints over part of it (`panelOnTop` hit-tests a point, so a floating drawer or
 * dialog above the panel doesn't count), or it has pushed the field below the bottom of the (keyboard-shrunk) viewport,
 * leaving too little of it to type in. A field scrolled off the top or in another column isn't the panel's doing.
 */
export function obscures(field: Rect, panel: Rect, viewport: Viewport, panelOnTop: (x: number, y: number) => boolean): boolean {
	// Not laid out (e.g. the settings page hides it).
	if (panel.bottom <= panel.top || panel.right <= panel.left) return false;
	const left = Math.max(field.left, panel.left);
	const right = Math.min(field.right, panel.right);
	if (left >= right) return false;
	const top = Math.max(field.top, panel.top);
	const bottom = Math.min(field.bottom, panel.bottom);
	if (top < bottom && panelOnTop((left + right) / 2, (top + bottom) / 2)) return true;
	if (field.bottom <= viewport.bottom) return false;
	// A tall composer only needs a line or so in view; a short field needs all of itself.
	const visible = Math.min(field.bottom, viewport.bottom) - Math.max(field.top, viewport.top);
	return visible < Math.min(field.bottom - field.top, 32);
}

/** Calls `hide` when a text field outside `panel` takes focus (touch-first) or ends up hidden by it, while `isOpen()`. */
export function installFocusGuard(panel: HTMLElement, opts: { isOpen: () => boolean; hide: () => void }) {
	/** The focused text field outside the shown panel, if any. */
	const focusedField = () => {
		const active = document.activeElement;
		if (!opts.isOpen() || !isTextField(active) || panel.contains(active)) return;
		const r = panel.getBoundingClientRect();
		return r.width > 0 && r.height > 0 ? active : undefined;
	};
	const check = () => {
		const field = focusedField();
		if (!field) return;
		const vv = window.visualViewport;
		const top = vv?.offsetTop ?? 0;
		const viewport = { top, bottom: top + (vv?.height ?? innerHeight) };
		const onTop = (x: number, y: number) => panel.contains(document.elementFromPoint(x, y));
		if (obscures(field.getBoundingClientRect(), panel.getBoundingClientRect(), viewport, onTop)) opts.hide();
	};
	let frame = 0;
	const schedule = () => {
		if (!frame) frame = requestAnimationFrame(() => ((frame = 0), check()));
	};

	document.addEventListener("focusin", () => {
		if (!focusedField()) return;
		if (typeof matchMedia === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches) opts.hide();
		else schedule();
	});
	// The keyboard opening (possibly animated, over several resizes) can squeeze the panes after the focus: check again.
	window.visualViewport?.addEventListener("resize", schedule);
}
