// Replay form of a history: image data replaced by content-addressed refs the page loads over HTTP (/event-image),
// so opening a session doesn't ship megabytes of base64 screenshots through the WebSocket.

import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import { imageRef, mapEventImages } from "./image-store.ts";
import type { Session } from "./session.ts";

type Stored = { mimeType: string; data: string };
/** ref -> image, per session: what /event-image serves of live images. Holds only strings already in the session's log. */
const index = new WeakMap<Session, Map<string, Stored>>();

/** A ref the page was given in a replay of the session, from its replay index (images it holds in memory). Images
 *  a restored transcript already held by ref are read from the session's image store instead (Session.images). */
export function replayImage(session: Session, ref: string): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
	const s = index.get(session)?.get(ref);
	return s && { mimeType: s.mimeType, bytes: Buffer.from(s.data, "base64") };
}

/** The image a ref names: from any session's replay index first (no disk), else from each distinct saved-image
 *  store once. */
export function findEventImage(sessions: Session[], ref: string): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
	for (const s of sessions) {
		const img = replayImage(s, ref);
		if (img) return img;
	}
	for (const store of new Set(sessions.map((s) => s.images))) {
		const img = store?.get(ref);
		if (img) return img;
	}
	return undefined;
}

/** The events as the page replays them: image data (agent images, images on user messages) swapped for refs.
 *  New objects where something changed; the session's own events are left as they are. */
export function replayEvents(session: Session, events: SessionEvent[]): SessionEvent[] {
	let m = index.get(session);
	if (!m) index.set(session, (m = new Map()));
	const known = m;
	return events.map((e) =>
		mapEventImages(e, (img) => {
			const f = imageRef(img);
			if (!known.has(f.ref)) known.set(f.ref, { mimeType: img.mimeType, data: img.data });
			return { ...img, data: "", ...f };
		}),
	);
}

/** A live event as the page replays it: a rewound one carrying a whole history gets that in replay form. */
export const replayEvent = (session: Session, e: SessionEvent): SessionEvent => (e.type === "rewound" && e.events ? { ...e, events: replayEvents(session, e.events) } : e);
