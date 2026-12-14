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

/** Whether a history references the ref: an image with data (hashed, as replayEvents does, via mapEventImages) or a
 *  restored one that already carries its ref with empty data. */
function referencesRef(events: SessionEvent[], ref: string): boolean {
	let found = false;
	const see = (img: { mimeType: string; data: string; ref?: string }) => {
		if (img.data ? imageRef(img).ref === ref : img.ref === ref) found = true;
	};
	for (const e of events) {
		if (e.type === "agent" && e.event.type === "image") see(e.event as { mimeType: string; data: string; ref?: string });
		else if (e.type === "user" && "images" in e) for (const i of e.images ?? []) see(i as { mimeType: string; data: string; ref?: string });
		if (found) return true;
	}
	return false;
}

/** The image a ref names: from any session's replay index first (no disk), else from each distinct saved-image
 *  store once. With `owned` (a user's own sessions, whose stores are usually shared with other users'), a store is
 *  only consulted for a session whose history references the ref, so a ref never seen in these sessions is not served. */
export function findEventImage(sessions: Session[], ref: string, opts?: { owned?: boolean }): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
	for (const s of sessions) {
		const img = replayImage(s, ref);
		if (img) return img;
	}
	const stores = new Set<NonNullable<Session["images"]>>();
	for (const s of sessions) if (s.images && (!opts?.owned || referencesRef(s.history(), ref))) stores.add(s.images);
	for (const store of stores) {
		const img = store.get(ref);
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
