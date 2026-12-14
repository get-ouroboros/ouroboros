import { LOOP_SENTINEL, type Wakeup } from "@get-ouroboros/ouroboros-protocol/types";

/** The delay range Claude Code's ScheduleWakeup clamps to, in seconds. */
export const MIN_WAKEUP_SECONDS = 60;
export const MAX_WAKEUP_SECONDS = 3600;
/** The delay used when the call has none (or a non-numeric one): the minimum. */
export const DEFAULT_WAKEUP_SECONDS = MIN_WAKEUP_SECONDS;


/** A ScheduleWakeup call's delay in seconds, clamped to what the runtime allows. */
export function wakeupDelay(delaySeconds: unknown): number {
	const n = typeof delaySeconds === "number" && Number.isFinite(delaySeconds) ? delaySeconds : DEFAULT_WAKEUP_SECONDS;
	return Math.min(MAX_WAKEUP_SECONDS, Math.max(MIN_WAKEUP_SECONDS, n));
}

/**
 * What a successful ScheduleWakeup call asks for: `undefined` when it ends the loop (`stop: true`), `null` when it is
 * to be ignored (no prompt), else the wakeup to keep (`noop` only marks a quiet tick: it still schedules). `now` is the current time in ms.
 */
export function wakeupFromInput(input: Record<string, unknown>, now: number): Wakeup | undefined | null {
	if (input.stop === true) return undefined;
	const prompt = typeof input.prompt === "string" ? input.prompt : "";
	if (!prompt.trim()) return null;
	const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : undefined;
	return { at: now + wakeupDelay(input.delaySeconds) * 1000, prompt, ...(reason && { reason }) };
}

/** The message that runs a fired wakeup: a note saying what it is, then the prompt the agent scheduled. */
export function wakeupPrompt(w: Pick<Wakeup, "prompt" | "reason">): string {
	const reason = w.reason?.trim() ? ` (reason: ${w.reason.trim()})` : "";
	const note =
		"<system-reminder>\nThis turn is the scheduled wakeup you set earlier with ScheduleWakeup" +
		reason +
		". Do the task below, then call ScheduleWakeup again to schedule the next iteration, or call it with stop: true to end the loop. " +
		"Don't treat this note as the user's request.\n</system-reminder>\n\n";
	if (w.prompt.trim() === LOOP_SENTINEL) {
		return (
			note +
			"Continue the autonomous loop you were running: pick up where you left off, do the next piece of work, and decide whether " +
			"another iteration is needed."
		);
	}
	return note + w.prompt;
}
