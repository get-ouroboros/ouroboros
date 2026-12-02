// Short tab titles for a task, written by a small model.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeExecutable } from "./compiled.ts";

const SYSTEM_PROMPT = "Write a 3–6 word title for this coding task. Reply with the title only, no quotes or trailing punctuation.";
const TIMEOUT_MS = 20_000;
const MAX_INPUT = 4000;
const MAX_TITLE = 60;

/** Tidy a model reply into a title: first line, no wrapping quotes or trailing period, capped. */
export function cleanTitle(raw: string): string | undefined {
	let t = raw.trim().split("\n", 1)[0]!.trim();
	t = t.replace(/^(title:\s*)/i, "").replace(/^["'`“‘*]+|["'`”’*]+$/g, "").replace(/[.\s]+$/, "").trim();
	if (t.length > MAX_TITLE) t = `${t.slice(0, MAX_TITLE - 1).trimEnd()}…`;
	return t || undefined;
}

/** A 3–6 word title for the task text, or undefined on any failure. Never throws. */
export async function generateTitle(text: string, cwd: string): Promise<string | undefined> {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
	try {
		const q = query({
			prompt: text.slice(0, MAX_INPUT),
			options: {
				cwd,
				model: "claude-haiku-5-5",
				systemPrompt: SYSTEM_PROMPT,
				tools: [],
				allowedTools: [],
				maxTurns: 1,
				persistSession: false,
				abortController: abort,
				pathToClaudeCodeExecutable: claudeExecutable(),
			},
		});
		for await (const m of q) {
			if (m.type === "result") return m.subtype === "success" ? cleanTitle(m.result) : undefined;
		}
	} catch {
		// fall through
	} finally {
		clearTimeout(timer);
	}
	return undefined;
}
