/** Queued steers wait at the foot of a pane's log (marked `data-queued`) until they are delivered; everything else
 *  added to the log goes above them. */

/** Mark (or unmark) a node as a queued steer waiting at the foot of its log. */
export function setQueued(node: HTMLElement, queued: boolean) {
	if (queued) node.dataset.queued = "";
	else delete node.dataset.queued;
}

export const isQueued = (node: Element): boolean => (node as HTMLElement).dataset?.queued !== undefined;

/** Marks the element an embedding app pins above the queued steers (see setPaneFoot in extend.ts). */
export const isFoot = (node: Element): boolean => (node as HTMLElement).dataset?.foot !== undefined;

/** The first queued steer of a log. */
export function firstQueued(log: HTMLElement): Element | undefined {
	for (const c of log.children) if (isQueued(c)) return c;
	return undefined;
}

/** Where new nodes go in front of: the pinned foot if there is one (it sits above the queued steers), else the first queued steer. */
function tail(log: HTMLElement): Element | undefined {
	for (const c of log.children) if (isFoot(c)) return c;
	return firstQueued(log);
}

/** Add nodes at the end of a log, above its pinned foot and queued steers. */
export function appendToLog(log: HTMLElement, ...nodes: Node[]) {
	const first = tail(log);
	if (first) first.before(...nodes);
	else log.append(...nodes);
}

/** The log's last child above its queued steers (what a newly added node would follow). */
export function lastAboveQueued(log: HTMLElement): Element | null {
	const first = tail(log);
	return first ? first.previousElementSibling : log.lastElementChild;
}
