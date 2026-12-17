// Ctrl+C-to-stop decisions with focus outside every pane. Pure, so they can be tested without a DOM.

/** Input types that hold no text, so there is nothing in them to type or copy. */
export const NO_TEXT = /^(checkbox|radio|range|file|color|button|submit|reset|image)$/;

type Focused = { tagName: string; type?: string; isContentEditable?: boolean };

/** Whether the focused element takes typed text, so Ctrl+C there belongs to it. */
export function isTextEntry(focused: Focused | null): boolean {
	if (!focused) return false;
	const tag = focused.tagName.toUpperCase();
	if (tag === "TEXTAREA" || tag === "SELECT") return true;
	if (tag === "INPUT") return !NO_TEXT.test(focused.type ?? "text");
	return !!focused.isContentEditable;
}

/**
 * Which stoppable pane a Ctrl+C from outside every pane goes to: the one last used, else a busy one, else the
 * first. Stop ends the whole session, so any stoppable pane will do; this only picks where the hint shows.
 */
export function stopPane<P>(stoppable: readonly P[], last: P | undefined, busy: (p: P) => boolean): P | undefined {
	return stoppable.find((x) => x === last) ?? stoppable.find(busy) ?? stoppable[0];
}
