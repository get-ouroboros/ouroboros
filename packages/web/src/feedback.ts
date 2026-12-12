// Feedback panel: what agents filed about the harness, newest first, with a badge on its sidebar button for entries not yet seen.
// Created on the first `feedback` message, so a server without a feedback store shows no button.

import type { FeedbackEntry } from "@get-ouroboros/ouroboros-protocol";
import { send } from "./connection.ts";
import { confirmDialog } from "./confirm.ts";
import { $, el } from "./dom.ts";
import { addPanel, type Panel } from "./extend.ts";
import { renderRich } from "./markdown.ts";
import { newSession, openFolder } from "./sidebar.ts";
import { roleLabel, storageKey } from "./store.ts";
import s from "./feedback.module.css";

export interface FeedbackMessage {
	type: "feedback";
	entries: FeedbackEntry[];
	path?: string;
}

/** Entries filed after `seen` (an ISO time; "" counts all), not counting dismissed ones. */
export const unseenCount = (entries: FeedbackEntry[], seen: string) => entries.filter((e) => e.at > seen && !e.dismissed).length;

const SEEN_KEY = "ouroboros.feedbackSeen";
let panel: Panel | undefined;
let showDismissed = false; // not persisted
let last: FeedbackMessage | undefined;

function readSeen(): string {
	try {
		return localStorage.getItem(storageKey(SEEN_KEY)) ?? "";
	} catch {
		return "";
	}
}

/** Records the newest entry as seen and clears the badge. */
function markSeen() {
	const newest = last?.entries.at(-1)?.at;
	try {
		if (newest && newest > readSeen()) localStorage.setItem(storageKey(SEEN_KEY), newest);
	} catch {}
	panel?.setBadge(undefined);
}

/** An entry's meta line: "Builder · claude:<model> · <time>", or for a subagent's entry "Builder › implementer ·
 *  claude:<subagent's model> · <time>", the session's model standing in when the subagent's is unknown. */
export function feedbackMeta(e: FeedbackEntry): string {
	const who = e.subagent ? `${roleLabel(e.role)} › ${e.subagent}` : roleLabel(e.role);
	const model = (e.subagent && e.subagentModel) || e.model;
	return [who, `${e.kind}:${model}`, new Date(e.at).toLocaleString()].join(" · ");
}

/** An entry's details and suggestion as Markdown lines, for under its title. */
const feedbackBody = (e: FeedbackEntry) => [e.details, ...(e.suggestion ? ["", "### Suggestion", "", e.suggestion] : [])];

/** The first message of a chat started from an entry: the entry itself, asking the agent to look into it. */
export function feedbackPrompt(e: FeedbackEntry): string {
	return [
		`An agent filed this ${e.category} feedback about the harness (${feedbackMeta(e)}):`,
		"",
		`## ${e.title}`,
		"",
		...feedbackBody(e),
		"",
		"Look into it: find where in the harness this comes from and propose how to address it.",
	].join("\n");
}

/** What Copy puts on the clipboard: the entry as Markdown, its category, meta line and directory under the title. */
export function feedbackMarkdown(e: FeedbackEntry): string {
	const meta = [e.category, feedbackMeta(e), ...(e.cwd ? [e.cwd] : [])].join(" · ");
	return [`## ${e.title}`, "", meta, "", ...feedbackBody(e)].join("\n");
}

function entry(e: FeedbackEntry): HTMLElement {
	const article = el("article", e.dismissed ? `${s.entry} ${s.dismissed}` : s.entry);
	const head = article.appendChild(el("div", s.head));
	const del = el("button", s.action, "Delete");
	del.type = "button";
	del.title = "Delete this entry (Shift-click to skip confirmation)";
	del.onclick = async (ev) => {
		const yes = ev.shiftKey || (await confirmDialog({ title: `Delete feedback "${e.title}"?`, body: "This can't be undone.", confirmLabel: "Delete" }));
		if (yes) send({ type: "deleteFeedback", feedbackId: e.id });
	};
	const dismiss = el("button", s.action, e.dismissed ? "Restore" : "Dismiss");
	dismiss.type = "button";
	dismiss.title = e.dismissed ? "Show this entry in the list again" : "Hide this entry (it stays in the file)";
	dismiss.onclick = () => send({ type: "dismissFeedback", feedbackId: e.id, dismissed: !e.dismissed });
	const chat = el("button", `${s.action} ${s.discuss}`, "Discuss");
	chat.type = "button";
	chat.title = "Start a new chat about this entry";
	chat.onclick = () => {
		newSession(openFolder("ouroboros"), feedbackPrompt(e));
		panel?.close();
	};
	const copy = el("button", s.action, "Copy");
	copy.type = "button";
	copy.title = "Copy this entry as Markdown";
	let reset: ReturnType<typeof setTimeout> | undefined;
	copy.onclick = () =>
		void navigator.clipboard.writeText(feedbackMarkdown(e)).then(
			() => {
				copy.textContent = "Copied";
				clearTimeout(reset);
				reset = setTimeout(() => (copy.textContent = "Copy"), 1200);
			},
			() => {},
		);
	// The panel (420px at most) is too narrow for the title beside four actions: they share the chip's row and the title
	// gets a row of its own. On the narrowest phones the actions wrap below the chip as one group.
	const actions = el("span", s.actions);
	actions.append(chat, copy, dismiss, del);
	head.append(el("span", s.chip, e.category), actions);
	article.append(el("strong", s.title, e.title));
	const line = article.appendChild(el("div", s.meta, feedbackMeta(e)));
	if (e.cwd) {
		const dir = line.appendChild(el("span", null, ` · ${e.cwd.split("/").filter(Boolean).at(-1) ?? e.cwd}`));
		dir.title = e.cwd;
	}
	// Filed from any directory, so no Run buttons that would run it in this one.
	renderRich(article.appendChild(el("div", s.details)), e.details, { runnable: false });
	if (e.suggestion) {
		article.append(el("div", s.label, "Suggestion"));
		renderRich(article.appendChild(el("div", s.details)), e.suggestion, { runnable: false });
	}
	return article;
}

/** Discuss needs the harness's own source: its buttons show only while an "ouroboros" folder is open. */
export function syncDiscuss() {
	panel?.body.classList.toggle(s.noDiscuss!, !openFolder("ouroboros"));
}

export function renderFeedback(m: FeedbackMessage) {
	if (!panel) {
		// Docked so wide windows keep the composer in view beside it.
		panel = addPanel({ id: "feedback", label: "Feedback", title: "Feedback agents filed about the harness", mode: "docked", onOpen: markSeen });
		panel.footer.classList.add(s.footer!);
		// Lives at the bottom of the sessions sidebar, just above Settings, rather than in the header.
		$("sessions").insertBefore(panel.button, $("settings-open"));
	}
	last = m;
	const hidden = m.entries.filter((e) => e.dismissed).length;
	// With none left to show, the toggle goes away: start hidden again for the next one dismissed.
	if (!hidden) showDismissed = false;
	const shown = m.entries.filter((e) => showDismissed || !e.dismissed);
	const nodes: HTMLElement[] = shown.toReversed().map(entry);
	if (!m.entries.length) nodes.push(el("p", s.empty, "No feedback yet. Agents file an entry when the harness gets in their way."));
	else if (!shown.length) nodes.push(el("p", s.empty, "No feedback to show."));
	if (hidden) {
		const toggle = el("button", s.toggle, showDismissed ? "Hide dismissed" : `Show ${hidden} dismissed`);
		toggle.type = "button";
		toggle.onclick = () => {
			showDismissed = !showDismissed;
			renderFeedback(last!);
		};
		nodes.push(toggle);
	}
	panel.body.replaceChildren(...nodes);
	panel.footer.textContent = m.path ? `Saved in ${m.path}` : "";
	syncDiscuss();
	if (panel.isOpen) return markSeen();
	const n = unseenCount(m.entries, readSeen());
	panel.setBadge(n ? String(n) : undefined, `${n} new`);
}
