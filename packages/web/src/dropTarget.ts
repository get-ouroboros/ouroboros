// Nested drop targets: an element inside a pane marked `data-drop-target` handles file drops itself (see attachments.ts).

/** Whether an event target sits inside a `data-drop-target` element within `zone`, so the pane's own drop zone should stay out of it. */
export function inNestedDropTarget(zone: Element, target: EventTarget | null): boolean {
	// A Text node (Firefox reports one as a drop target) has no closest(): start from its parent element.
	const from = target instanceof Element ? target : ((target as Node | null)?.parentElement ?? null);
	const hit = from?.closest("[data-drop-target]") ?? null;
	return !!hit && zone.contains(hit);
}
