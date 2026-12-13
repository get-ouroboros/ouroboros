/** Queued steers wait at the foot of a pane's log (marked `data-queued`) until they are delivered; everything else
 *  added to the log goes above them. */

/** Mark (or unmark) a node as a queued steer waiting at the foot of its log. */
export function setQueued(node: HTMLElement, queued: boolean) {
	if (queued) node.dataset.queued = "";
	else delete node.dataset.queued;
}

export const isQueued = (node: Element): boolean => (node as HTMLElement).dataset?.queued !== undefined;

function firstQueued(log: HTMLElement): Element | undefined {
	for (const c of log.children) if (isQueued(c)) return c;
	return undefined;
}

/** Add nodes at the end of a log, above its queued steers. */
export function appendToLog(log: HTMLElement, ...nodes: Node[]) {
	const first = firstQueued(log);
	if (first) first.before(...nodes);
	else log.append(...nodes);
}

/** The log's last child above its queued steers (what a newly added node would follow). */
export function lastAboveQueued(log: HTMLElement): Element | null {
	const first = firstQueued(log);
	return first ? first.previousElementSibling : log.lastElementChild;
}
