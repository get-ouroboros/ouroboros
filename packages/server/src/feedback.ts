// Feedback agents file about the harness itself, one JSON line per entry in ~/.ouroboros/feedback.jsonl.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FEEDBACK_CATEGORIES, FEEDBACK_LIMITS, type FeedbackEntry, type FeedbackInput, type FeedbackReport } from "@get-ouroboros/ouroboros-protocol/types";
import { appHome, envPrefix } from "./persist.ts";

/** Feedback file: $<APP>_FEEDBACK_FILE, else <appHome>/feedback.jsonl (default app: OUROBOROS_FEEDBACK_FILE,
 *  ~/.ouroboros/feedback.jsonl). */
export const feedbackPath = (appName = "ouroboros") => process.env[`${envPrefix(appName)}_FEEDBACK_FILE`] || join(appHome(appName), "feedback.jsonl");

/** `s` cut to `max` characters, ending with "…" when cut. */
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A checked FeedbackInput from `v`: trimmed, title on one line, each field cut to FEEDBACK_LIMITS. Throws when the
 *  category is unknown or the title or details are empty. */
export function parseFeedbackInput(v: unknown): FeedbackInput {
	const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
	const category = o.category as FeedbackInput["category"];
	if (!FEEDBACK_CATEGORIES.includes(category)) throw new Error(`category must be one of: ${FEEDBACK_CATEGORIES.join(", ")}.`);
	const text = (k: string) => (typeof o[k] === "string" ? o[k].trim() : "");
	const title = text("title").replace(/\s+/g, " ");
	const details = text("details");
	if (!title) throw new Error("title must be non-empty text.");
	if (!details) throw new Error("details must be non-empty text.");
	const suggestion = text("suggestion");
	return {
		category,
		title: cut(title, FEEDBACK_LIMITS.title),
		details: cut(details, FEEDBACK_LIMITS.details),
		...(suggestion && { suggestion: cut(suggestion, FEEDBACK_LIMITS.suggestion) }),
	};
}

/** `v` as a one-line label cut to `max`; "" when it is not text or is blank. */
export const label = (v: unknown, max: number) => (typeof v === "string" ? cut(v.trim().replace(/\s+/g, " "), max) : "");

const isEntry = (v: unknown): v is FeedbackEntry => {
	const o = v as Record<string, unknown> | null;
	return !!o && typeof o === "object" && ["id", "at", "title", "details"].every((k) => typeof o[k] === "string");
};

/** A stored line's entry, with a subagent or subagentModel that is not text (or a model without a subagent) dropped.
 *  Lines written before these fields existed lack them and load as the session agent's. */
function readEntry(v: FeedbackEntry): FeedbackEntry {
	const { subagent, subagentModel, dismissed, ...r } = v;
	const rest = typeof dismissed === "string" && dismissed ? { ...r, dismissed } : r;
	if (typeof subagent !== "string" || !subagent) return rest;
	return { ...rest, subagent, ...(typeof subagentModel === "string" && subagentModel && { subagentModel }) };
}

export class FeedbackStore {
	private listeners = new Set<() => void>();

	constructor(readonly path = feedbackPath()) {}

	/** Checks and appends an entry, notifies subscribers, and returns it. Filesystem errors throw. */
	add(report: FeedbackReport & { sessionId?: string; cwd?: string }): FeedbackEntry {
		const { role, kind, model, sessionId, cwd } = report;
		const subagent = label(report.subagent, FEEDBACK_LIMITS.subagent);
		const subagentModel = subagent && label(report.subagentModel, FEEDBACK_LIMITS.subagentModel);
		const entry: FeedbackEntry = {
			id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
			at: new Date().toISOString(),
			...parseFeedbackInput(report),
			role,
			kind,
			model,
			...(subagent && { subagent }),
			...(subagentModel && { subagentModel }),
			...(sessionId && { sessionId }),
			...(cwd && { cwd }),
		};
		mkdirSync(dirname(this.path), { recursive: true });
		appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
		for (const l of this.listeners) l();
		return entry;
	}

	/** The newest `limit` entries, oldest first. Re-reads the file each call: other processes append to it too. */
	list(limit = 100): FeedbackEntry[] {
		const text = this.read();
		const entries: FeedbackEntry[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const v: unknown = JSON.parse(line);
				if (isEntry(v)) entries.push(readEntry(v));
			} catch {
				// a broken line: skip it
			}
		}
		return limit > 0 ? entries.slice(-limit) : [];
	}

	/** Removes the entry with this id from the file and notifies subscribers. Returns whether one was
	 *  found. */
	remove(id: string): boolean {
		return this.rewrite(id, () => null);
	}

	/** Marks the entry dismissed (stamped with the current time) or restores it, and notifies subscribers. Returns
	 *  whether one was found. */
	setDismissed(id: string, dismissed: boolean): boolean {
		return this.rewrite(id, (o) => {
			const { dismissed: _, ...rest } = o;
			return dismissed ? { ...rest, dismissed: new Date().toISOString() } : rest;
		});
	}

	/** Replaces the line of the entry with this id by `change`'s result (null drops it), keeping broken lines, and
	 *  notifies subscribers. Returns whether the entry was found. Rewrites the file through a temporary one, so a
	 *  reader never sees it half-written. */
	private rewrite(id: string, change: (o: Record<string, unknown>) => Record<string, unknown> | null): boolean {
		let found = false;
		const out: string[] = [];
		for (const l of this.read().split("\n")) {
			if (!l.trim()) continue;
			let o: Record<string, unknown> | undefined;
			try {
				const v = JSON.parse(l);
				if (v && typeof v === "object" && v.id === id) o = v;
			} catch {
				// a broken line: keep it
			}
			if (!o) {
				out.push(l);
				continue;
			}
			found = true;
			const next = change(o);
			if (next) out.push(JSON.stringify(next));
		}
		if (!found) return false;
		const tmp = `${this.path}.${process.pid}.tmp`;
		writeFileSync(tmp, out.map((l) => `${l}\n`).join(""));
		renameSync(tmp, this.path);
		for (const l of this.listeners) l();
		return true;
	}

	/** The file's text; "" when it is missing or unreadable. */
	private read(): string {
		try {
			return readFileSync(this.path, "utf8");
		} catch {
			return "";
		}
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}
