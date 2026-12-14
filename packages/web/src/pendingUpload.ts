// A message with attachments takes a while to leave the page: the files are read, then one big WebSocket frame drains.
// Until the server echoes it back, a dimmed bubble at the foot of the pane's log shows the text, the files and the
// progress, so the prompt doesn't seem to vanish.
//
// Each send owns its bubble through the handle beginPending returns. Once sent, a bubble is matched by its request id
// when the server rejects the message, and by role (oldest first) when the server echoes it.

import { bufferedAmount, isOnline } from "@get-ouroboros/ouroboros-client";
import { formatBytes, type Role } from "@get-ouroboros/ouroboros-protocol";
import type { Chip, ReadProgress } from "./attachments.ts";
import { el, icon } from "./dom.ts";
import { flash } from "./flash.ts";
import { appendToLog } from "./logFoot.ts";
import css from "./transcript.module.css";

/** A quick message never shows the bubble: it is revealed only if the work outlasts this. */
const REVEAL_MS = 150;
const POLL_MS = 100;
/** Gives up on a bubble that no echo ever replaces (the server dropped the message, say). Not armed while the
 *  socket is still draining: a slow link may take longer, and a drop is noticed by connectionLost. */
const GIVE_UP_MS = 2 * 60_000;

interface Pending {
	role: Role;
	/** The request id the message was sent with. */
	id: string;
	node: HTMLElement;
	bar: HTMLElement;
	fill: HTMLElement;
	label: HTMLElement;
	state: "reading" | "sending" | "processing";
	timers: { reveal?: ReturnType<typeof setTimeout>; giveUp?: ReturnType<typeof setTimeout>; poll?: ReturnType<typeof setInterval> };
	restore: () => void;
}

const pendings: Pending[] = [];
let nextId = 0;

export const percent = (done: number, total: number) => (total > 0 ? Math.max(0, Math.min(100, Math.floor((done / total) * 100))) : 0);

function setProgress(x: Pending, text: string, pct?: number) {
	x.label.textContent = pct === undefined ? text : `${text} ${pct}%`;
	if (pct === undefined) {
		x.bar.removeAttribute("aria-valuenow");
		x.bar.dataset.indeterminate = "";
		x.fill.style.width = "";
	} else {
		delete x.bar.dataset.indeterminate;
		x.bar.setAttribute("aria-valuenow", String(pct));
		x.fill.style.width = `${pct}%`;
	}
}

function forget(x: Pending) {
	clearTimeout(x.timers.reveal);
	clearTimeout(x.timers.giveUp);
	clearInterval(x.timers.poll);
	x.node.remove();
	const i = pendings.indexOf(x);
	if (i >= 0) pendings.splice(i, 1);
}

/** Drops the bubble and puts the text back in the composer, to be sent again. */
function fail(x: Pending, why?: string) {
	forget(x);
	x.restore();
	if (why) flash(why);
}

const armGiveUp = (x: Pending) => {
	clearTimeout(x.timers.giveUp);
	x.timers.giveUp = setTimeout(() => forget(x), GIVE_UP_MS);
};

function chipNode(c: Chip): HTMLElement {
	const n = el("span", css.userFile);
	n.title = `${c.name} (${formatBytes(c.size)})`;
	n.append(icon("file"), el("span", css.userFileName, c.name), el("span", css.userFileSize, formatBytes(c.size)));
	return n;
}

export interface PendingHandle {
	/** The request id to send the message with, so a rejection finds this bubble. */
	id: string;
	/** Bytes of the files read so far. */
	read(p: ReadProgress): void;
	/** The message was handed to the socket (`ok`), or was not (the bubble goes and the text comes back). */
	sent(ok: boolean): void;
	/** Nothing will be sent: the bubble goes (the caller restores the text if it should). */
	cancel(): void;
}

/**
 * Starts a pending bubble at the foot of `log`; hidden for a moment so a small attachment doesn't flicker.
 * `restore` puts the text back in the composer when the upload fails; `pin` keeps the pane at its latest message.
 */
export function beginPending(role: Role, log: HTMLElement, text: string, chips: Chip[], restore: () => void, pin: () => void): PendingHandle {
	const node = el("div", `${css.userWrap} ${css.msg} ${css.pending}`);
	node.hidden = true;
	if (chips.length) node.appendChild(el("div", css.userFiles)).append(...chips.map(chipNode));
	if (text) node.append(el("div", css.user, text));
	const bar = el("div", css.pendingBar);
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", "100");
	bar.setAttribute("aria-label", "Upload progress");
	const fill = bar.appendChild(el("div", css.pendingFill));
	const label = el("div", css.pendingLabel);
	label.setAttribute("aria-live", "polite");
	node.append(bar, label);
	const x: Pending = { role, id: `upload-${++nextId}`, node, bar, fill, label, state: "reading", timers: {}, restore };
	setProgress(x, "Reading files…", 0);
	pendings.push(x);
	appendToLog(log, node);
	x.timers.reveal = setTimeout(() => {
		if (!node.isConnected) return forget(x);
		node.hidden = false;
		pin();
	}, REVEAL_MS);
	armGiveUp(x);
	return {
		id: x.id,
		read: ({ loaded, total }) => {
			if (x.state !== "reading") return;
			setProgress(x, "Reading files…", percent(loaded, total));
			armGiveUp(x);
		},
		sent: (ok) => sent(x, ok),
		cancel: () => forget(x),
	};
}

function sent(x: Pending, ok: boolean) {
	if (x.state !== "reading" || !pendings.includes(x)) return;
	// The log was cleared (a session switch or replay) while the files were read: nothing to show.
	if (!x.node.isConnected) return forget(x);
	if (!ok) return fail(x);
	const queued = bufferedAmount();
	let left = queued;
	const tick = () => {
		if (!x.node.isConnected) return forget(x);
		// Checked first: a dropped socket (or the fresh one that replaces it) reports nothing buffered.
		if (!isOnline()) return fail(x, "Upload failed: connection lost.");
		left = Math.min(left, bufferedAmount());
		if (left > 0) return setProgress(x, "Uploading…", percent(queued - left, queued));
		clearInterval(x.timers.poll);
		x.state = "processing";
		setProgress(x, "Processing…");
		armGiveUp(x);
	};
	x.state = "sending";
	clearTimeout(x.timers.giveUp);
	setProgress(x, "Uploading…", 0);
	if (queued === 0) return tick();
	x.timers.poll = setInterval(tick, POLL_MS);
}

/** The server echoed one of `role`'s messages: it replaces the oldest bubble of that role that was sent. */
export function dropPending(role: Role) {
	const x = pendings.find((y) => y.role === role && y.state !== "reading");
	if (x) forget(x);
}

/** The server refused the message sent with request id `id` (it flashes why): its text comes back to the composer. */
export function rejectPending(id: string | undefined) {
	const x = id === undefined ? undefined : pendings.find((y) => y.id === id);
	if (x) fail(x);
}

/** The socket dropped: a message still uploading, or not yet confirmed, may never have arrived. */
export function connectionLost() {
	const lost = pendings.filter((x) => x.state !== "reading");
	for (const x of lost) fail(x);
	if (lost.length) flash("Connection lost before the upload was confirmed; check the chat before sending it again.");
}

/** The pane's log was cleared: its bubbles (and their timers) go with it. */
export function clearPending(role: Role) {
	for (const x of pendings.filter((y) => y.role === role)) forget(x);
}
