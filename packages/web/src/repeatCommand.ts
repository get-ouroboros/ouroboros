// The /super-loop (/sl) and /loop-review (/lr) composer commands: how a typed line parses.

import { DEFAULT_PASSES } from "@get-ouroboros/ouroboros-protocol";

/**
 * The command, number of passes and prompt a typed /super-loop or /loop-review line gives, or undefined when the line is
 * neither. A leading all-digits word is the count, even when it is the only word; without one it is DEFAULT_PASSES. The
 * count is returned as typed, in range or not: the caller checks it. The command word matches case-sensitively, as
 * resolveCommand does.
 */
export function parseRepeatCommand(text: string): { name: "/super-loop" | "/loop-review"; passes: number; prompt: string } | undefined {
	const m = /^\/(super-loop|sl|loop-review|lr)(?:\s+([\s\S]*))?$/.exec(text);
	if (!m) return undefined;
	const name = m[1] === "super-loop" || m[1] === "sl" ? "/super-loop" : "/loop-review";
	const rest = (m[2] ?? "").trim();
	const counted = /^(\d+)(?:\s+([\s\S]*))?$/.exec(rest);
	return counted ? { name, passes: Number(counted[1]), prompt: counted[2] ?? "" } : { name, passes: DEFAULT_PASSES, prompt: rest };
}
