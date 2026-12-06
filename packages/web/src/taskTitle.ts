// The page title the task gives before the session has a generated one (pure, so it is unit-tested without a DOM).

const MAX = 60;

/** The first line of a message to the primary role, capped; undefined for one without text or a /tag (which the
 *  server does not title the session from either). */
export function taskLine(text: string): string | undefined {
	const t = text.trim();
	if (/^\/tag(?:\s|$)/.test(t)) return undefined;
	const line = t.split("\n", 1)[0]!.trim();
	if (!line) return undefined;
	return line.length > MAX ? `${line.slice(0, MAX - 1).trimEnd()}…` : line;
}

/** The task title of the primary's transcript: its first message with a title line. Editing that message or any
 *  before it takes it out of the transcript, and the title with it. */
export function createTaskTitle() {
	/** The editable messages up to and including the titling one. */
	let mids: string[] = [];
	let title: string | undefined;
	return {
		get current() {
			return title;
		},
		/** A chat message to the primary role, in transcript order. */
		add(text: string, mid?: string) {
			if (title !== undefined) return;
			if (mid) mids.push(mid);
			title = taskLine(text);
		},
		/** The message with this id and everything after it left the transcript. */
		rewind(mid: string) {
			const k = mids.indexOf(mid);
			if (k < 0) return;
			mids.splice(k);
			title = undefined;
		},
		/** The transcript was cleared or is being replaced. */
		clear() {
			mids = [];
			title = undefined;
		},
	};
}
