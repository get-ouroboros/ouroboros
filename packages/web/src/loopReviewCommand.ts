// The /loop-review (/lr) composer command: how a typed line parses.

import { DEFAULT_PASSES } from "@get-ouroboros/ouroboros-protocol";

/**
 * The number of passes and the prompt a typed /loop-review line gives, or undefined when the line is not that command. A
 * leading all-digits word is the count, even when it is the only word; without one it is DEFAULT_PASSES. The count is
 * returned as typed, in range or not: the caller checks it. The command word matches case-sensitively, as resolveCommand
 * does.
 */
export function parseLoopReviewCommand(text: string): { passes: number; prompt: string } | undefined {
	const m = /^\/(?:loop-review|lr)(?:\s+([\s\S]*))?$/.exec(text);
	if (!m) return undefined;
	const rest = (m[1] ?? "").trim();
	const counted = /^(\d+)(?:\s+([\s\S]*))?$/.exec(rest);
	return counted ? { passes: Number(counted[1]), prompt: counted[2] ?? "" } : { passes: DEFAULT_PASSES, prompt: rest };
}
