// Feedback agents file about the harness itself, one JSON line per entry in ~/.ouroboros/feedback.jsonl.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FEEDBACK_CATEGORIES, FEEDBACK_LIMITS, type FeedbackEntry, type FeedbackInput, type FeedbackReport } from "@zolbooo/ouroboros-protocol/types";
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

const isEntry = (v: unknown): v is FeedbackEntry => {
	const o = v as Record<string, unknown> | null;
	return !!o && typeof o === "object" && ["id", "at", "title", "details"].every((k) => typeof o[k] === "string");
};

export class FeedbackStore {
	private listeners = new Set<(e: FeedbackEntry) => void>();

	constructor(readonly path = feedbackPath()) {}

	/** Checks and appends an entry, notifies subscribers, and returns it. Filesystem errors throw. */
	add(report: FeedbackReport & { sessionId?: string; cwd?: string }): FeedbackEntry {
		const { role, kind, model, sessionId, cwd } = report;
		const entry: FeedbackEntry = {
			id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
			at: new Date().toISOString(),
			...parseFeedbackInput(report),
			role,
			kind,
			model,
			...(sessionId && { sessionId }),
			...(cwd && { cwd }),
		};
		mkdirSync(dirname(this.path), { recursive: true });
		appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
		for (const l of this.listeners) l(entry);
		return entry;
	}

	/** The newest `limit` entries, oldest first. Re-reads the file each call: other processes append to it too. */
	list(limit = 100): FeedbackEntry[] {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch {
			return []; // missing or unreadable
		}
		const entries: FeedbackEntry[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const v: unknown = JSON.parse(line);
				if (isEntry(v)) entries.push(v);
			} catch {
				// a broken line: skip it
			}
		}
		return limit > 0 ? entries.slice(-limit) : [];
	}

	subscribe(fn: (e: FeedbackEntry) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}
