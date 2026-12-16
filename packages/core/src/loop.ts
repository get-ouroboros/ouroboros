// The builder loop: build, then alternate simplifier review (correctness, then simplifications) and builder apply.
// UI-free.

import { NO_SUGGESTIONS } from "@get-ouroboros/ouroboros-protocol/events";
import type { AgentEvent, Backend, Role, TurnResult } from "@get-ouroboros/ouroboros-protocol/types";
import { CORRECTNESS_CHECK, DESIGN_CHECK } from "./review-criteria.ts";

export { NO_SUGGESTIONS };

export interface LoopOptions {
	/** The task for the initial build turn; also shown to the simplifier as context. */
	task?: string;
	/** The user's instructions for the reviewer; added to every review prompt. A function is read before each review, so a running loop picks up added instructions. */
	reviewFocus?: string | (() => string | undefined);
	/** Skip the build turn and review the work the builder has already done. */
	skipBuild?: boolean;
	/** With skipBuild: the builder's last message, shown to the simplifier. */
	builderMessage?: string;
	/** Review rounds; a function is read before each round, so a running loop picks up changes. */
	rounds: number | (() => number);
	builder: Pick<Backend, "send" | "interrupt">;
	simplifier: Pick<Backend, "send" | "interrupt">;
	onEvent: (role: Role, e: AgentEvent) => void;
	onPhase: (phase: string, role?: Role) => void;
	/** Optional hooks around each agent turn (the session uses them to tag events with turn ids). */
	onTurnStart?: (role: Role) => void | Promise<void>;
	onTurnEnd?: (role: Role, result: TurnResult) => void;
	signal?: AbortSignal;
	/** Asked when a simplifier turn ends cancelled: true if the user stopped it to hand its partial review on. */
	handedOver?: () => boolean;
	/** Asked before each review: true when the simplifier's conversation was cleared since its last loop review, so it gets the first round's full prompt with the task. */
	reviewerCleared?: () => boolean;
	/** Asked after each builder turn (build or apply): the prompt of a further builder turn the builder still needs before its step is done (a wakeup it scheduled, once due), or undefined when it is done. May wait. */
	nextBuilderTurn?: (signal?: AbortSignal) => Promise<string | undefined>;
	/** Called with a function while the loop is in its build step (the build turn and the builder's follow-up turns), and with undefined when that step ends. The function starts the round-1 review at once, in parallel with the build, and returns whether it did (false when one is already started or the loop was stopped). The review's findings go to apply round 1 once the build ends; a review that finds nothing, or fails on its own, is replaced by the normal round-1 review after the build. */
	onEarlyReview?: (start: (() => boolean) | undefined) => void;
	/** Continue an interrupted loop from this step (task and rounds as before). */
	resume?: LoopResume;
}

export type StopReason = "no-suggestions" | "max-rounds" | "cancelled" | "error";

/** A step of the loop; where an interrupted loop picks up again. */
export type LoopStep = { phase: "build" } | { phase: "review"; round: number } | { phase: "apply"; round: number; suggestions: string };

export interface LoopResume {
	step: LoopStep;
	/** The builder's latest message at that point (shown to the simplifier). */
	builderMessage?: string;
}

export interface LoopSummary {
	/** Review rounds started. */
	rounds: number;
	stopped: StopReason;
	costUsd?: number;
	/** When stopped is "cancelled" or "error": the interrupted step, to continue the loop from. */
	resume?: LoopResume;
}

/** Prefixed to a partial review the user handed over before the simplifier finished. */
export const HANDOVER_NOTE = "(The user stopped the reviewer before it finished; these are its findings so far, possibly incomplete.)";

/** Prefixed to the prompt of a step that is re-run after it was stopped or failed. */
export const CONTINUE_NOTE = "Your previous turn on this step was interrupted before it finished. Continue from where you left off.";

export function isNoSuggestions(reply: string): boolean {
	const t = reply.trim();
	return t === "" || (t.includes(NO_SUGGESTIONS) && t.length <= 300);
}

export function reviewPrompt(round: number, task: string | undefined, builderMessage: string | undefined, focus?: string): string {
	const message = `The builder's latest message:\n<builder_message>\n${builderMessage?.trim() || "(none available)"}\n</builder_message>`;
	const format = `Reply with a "Correctness" section, a short numbered list of the bugs, then a "Simplifications" section, a short numbered list of simplifications (file, what to change, and why); omit a section that would be empty. Write the whole review directly in your chat reply: do not save it to a file, plan, artifact or document, and do not create or edit any files yourself; the builder will make the changes. If there are neither correctness issues nor simplifications, reply with exactly ${NO_SUGGESTIONS}.`;
	const correctness = `Review in two parts, in this order. First, correctness: ${CORRECTNESS_CHECK}`;
	const criteria = `Second, simplifications, only for code that is correct (a bug gets fixed first): suggest concrete simplifications that keep the behaviour the same: removing code, abstractions, options or files that aren't needed, merging duplicated logic, deleting dead code, or using a plainly simpler approach. Only include changes that are clearly worth making.`;
	// The structure rules of the deslop-please linter (https://github.com/deterministic-machines/deslop-please).
	const structure = [
		`Also review the structure of the code the builder touched, by one idea: deep modules with narrow interfaces, so a caller only needs to know the interface. Look for:`,
		`- module cycle: modules that use each other.`,
		`- tangle: types or modules that know each other without forming a module cycle, such as a module and its child module.`,
		`- field leak: a type's fields read or written by code outside the type, in several places.`,
		`- shallow module: a module whose callers use most of its functions, so its interface hides little.`,
		`Fix these from first principles, not with mechanical moves that only hide them (a getter per field or a re-export). For a module cycle or tangle, work out the intended layers of abstraction and which module belongs at which layer. For a field leak or shallow module, ask why the fields or functions exist and how they are used, and whether that use can go behind a narrow interface; treat the leaks of one type together rather than one at a time. For each structural suggestion, add a small text diagram of the structure before and after.`,
	].join("\n");
	const head = round > 1
		? [
			`The builder has applied (or declined, with reasons) your earlier findings.`,
			message,
			`Now do a fresh, full review of the current code, as if seeing it for the first time. Don't just check whether your earlier findings were addressed: re-check the correctness of the builder's latest changes too, since fixes and simplifications can introduce bugs, and the changes may have exposed new opportunities that earlier rounds missed. Re-read the changed files and the code around them (git diff against the starting point, if this is a git repository). Don't repeat a finding the builder declined unless its reason is wrong.`,
		]
		: [
			`You are reviewing work that another agent, the builder, did in this working directory.`,
			task ? `The task it was given:\n<task>\n${task.trim()}\n</task>` : `The builder's task isn't restated here; infer it from the code and its message.`,
			message,
			`Don't rely on that summary. Inspect the actual files and the diff (git status / git diff, if this is a git repository) yourself.`,
		];
	const instructions = focus?.trim() ? [`The user's instructions for this review:\n<user_instructions>\n${focus.trim()}\n</user_instructions>`] : [];
	return [...head, ...instructions, correctness, criteria, structure, DESIGN_CHECK, format].join("\n\n");
}

export function applyPrompt(suggestions: string): string {
	return [
		`A reviewer looked at your work; its findings below may include correctness issues and simplifications. The reviewer cannot edit files, so making the changes is up to you.`,
		`<findings>\n${suggestions}\n</findings>`,
		`Check each correctness issue against the code and fix the ones you confirm are real, even where the fix changes behaviour. Implement the simplifications you agree with; skip any that would change behaviour or make the code worse. Afterwards, re-run whatever checks the project has (tests, typecheck, lint). End with a brief list of what you fixed or applied and what you skipped, with a reason for each skip.`,
	].join("\n\n");
}

function halt(r: TurnResult): StopReason | undefined {
	// A turn that finished before a stop landed counts; the next turn() then returns cancelled without running.
	return r.stopReason === "cancelled" ? "cancelled" : r.stopReason === "error" ? "error" : undefined;
}

function failed(h: StopReason, who: string): string {
	return h === "cancelled" ? "cancelled" : `stopped: ${who} turn failed`;
}

export async function runLoop(o: LoopOptions): Promise<LoopSummary> {
	if (!o.resume && !o.skipBuild && !o.task?.trim()) throw new Error("runLoop: a task is required unless skipBuild is set");
	let costUsd: number | undefined;
	// The backends with a turn in flight: two at once while an early review runs beside the build.
	const active = new Set<LoopOptions["builder"]>();
	const onAbort = () => void [...active].map((b) => b.interrupt());
	const focus = () => (typeof o.reviewFocus === "function" ? o.reviewFocus() : o.reviewFocus);
	o.signal?.addEventListener("abort", onAbort);

	let earlySuggestions: string | undefined;
	let builderMessage = o.resume ? o.resume.builderMessage : o.builderMessage;
	/** The first turn re-runs a step the user stopped. */
	let continuing = !!o.resume;
	const cancelled: TurnResult = { text: "", stopReason: "cancelled" };
	const turn = async (role: Role, promptOf: string | (() => string), early = false): Promise<TurnResult> => {
		// Stopped between turns: don't start the next one.
		if (o.signal?.aborted) return cancelled;
		await o.onTurnStart?.(role);
		// Stopped while the hook waited (e.g. for a reset): end the turn it began without sending.
		if (o.signal?.aborted) {
			o.onTurnEnd?.(role, cancelled);
			return cancelled;
		}
		// Evaluated only now, so a prompt that consumes state (reviewerCleared) is not spent by a turn that never runs.
		let prompt = typeof promptOf === "function" ? promptOf() : promptOf;
		// An early review is not the step that was stopped.
		if (continuing && !early) prompt = `${CONTINUE_NOTE}\n\n${prompt}`;
		if (!early) continuing = false;
		const backend = role === "builder" ? o.builder : o.simplifier;
		active.add(backend);
		let result: TurnResult;
		let streamed = ""; // top-level text so far, in case a cancelled turn reports none
		try {
			result = await backend.send(prompt, (e) => {
				if (e.type === "text" && !e.parentId) streamed += e.text;
				o.onEvent(role, e);
			});
		} catch (e) {
			// A backend that throws (e.g. a connection error) fails the step like an error result, so it can be continued.
			result = { text: "", stopReason: "error", error: e instanceof Error ? e.message : String(e) };
		} finally {
			active.delete(backend);
		}
		if (result.stopReason === "cancelled" && !result.text.trim()) result = { ...result, text: streamed };
		o.onTurnEnd?.(role, result);
		if (result.costUsd !== undefined) costUsd = (costUsd ?? 0) + result.costUsd;
		return result;
	};
	/** Runs the builder's follow-up turns (see nextBuilderTurn) until it is done; the failed turn's stop reason, if any. */
	const followUps = async (): Promise<StopReason | undefined> => {
		for (let p; (p = await o.nextBuilderTurn?.(o.signal)) !== undefined; ) {
			const r = await turn("builder", p);
			const h = halt(r);
			if (h) return h;
			// A follow-up that only ran tools keeps the builder's earlier summary for the reviewer.
			if (r.text.trim()) builderMessage = r.text;
		}
		// Stopped while waiting for the next one: the step is unfinished.
		if (o.signal?.aborted) return "cancelled";
	};
	const finish = (rounds: number, stopped: StopReason, phase: string, step?: LoopStep): LoopSummary => {
		o.onPhase(phase);
		const resume = (stopped === "cancelled" || stopped === "error") && step ? { resume: { step, builderMessage } } : {};
		return { rounds, stopped, costUsd, ...resume };
	};

	try {
		const start: LoopStep = o.resume?.step ?? (o.skipBuild ? { phase: "review", round: 1 } : { phase: "build" });
		if (o.signal?.aborted) return finish(0, "cancelled", "cancelled", start);
		/** The round-1 review started beside the build (see onEarlyReview). */
		let early: Promise<TurnResult> | undefined;
		if (start.phase === "build") {
			o.onPhase("build", "builder");
			o.onEarlyReview?.(() => {
				if (early || o.signal?.aborted) return false;
				const note = "(The builder is still working and has not written its summary yet.)";
				early = turn("simplifier", () => reviewPrompt(1, o.task, note, focus()), true);
				return true;
			});
			// The build failed or was stopped: an early review still running is dropped, and the loop resumes at the build.
			const abandon = async (h: StopReason): Promise<LoopSummary> => {
				o.onEarlyReview?.(undefined);
				if (early) {
					void o.simplifier.interrupt();
					await early.catch(() => {});
				}
				return finish(0, h, failed(h, "builder"), start);
			};
			let h: StopReason | undefined;
			try {
				const r = await turn("builder", o.task!);
				h = halt(r);
				if (!h) {
					builderMessage = r.text;
					h = await followUps();
				}
			} catch (e) {
				await abandon("error");
				throw e;
			}
			if (h) return abandon(h);
			o.onEarlyReview?.(undefined);
			if (early) {
				const review = await early;
				// Stopped meanwhile: the build is done, so resume at the first review.
				if (o.signal?.aborted) return finish(1, "cancelled", "cancelled", { phase: "review", round: 1 });
				const handedOver = review.stopReason === "cancelled" && !!o.handedOver?.();
				// Anything else that went wrong, or nothing to apply, falls back to the normal round-1 review.
				if ((review.stopReason !== "error" && review.stopReason !== "cancelled") || handedOver) {
					if (!isNoSuggestions(review.text)) earlySuggestions = handedOver ? `${HANDOVER_NOTE}\n\n${review.text.trim()}` : review.text.trim();
				}
			}
		}
		const maxRounds = () => (typeof o.rounds === "function" ? o.rounds() : o.rounds);
		const first = start.phase === "build" ? 1 : start.round;
		// The last round run (rounds may change while the loop runs, so count rather than read the setting).
		let ran = first - 1;
		for (let round = first; round <= maxRounds() || (round === first && start.phase === "apply"); round++) {
			let suggestions: string;
			if (round === first && start.phase === "apply") suggestions = start.suggestions;
			else if (round === first && earlySuggestions !== undefined) suggestions = earlySuggestions;
			else {
				o.onPhase(`review ${round}/${maxRounds()}`);
				const review = await turn("simplifier", () => reviewPrompt(o.reviewerCleared?.() ? 1 : round, o.task, builderMessage, focus()));
				let hr = halt(review);
				// Stopped with "hand over": pass on whatever the simplifier wrote so far instead of discarding it.
				const handedOver = hr === "cancelled" && !o.signal?.aborted && !!o.handedOver?.();
				if (handedOver) hr = undefined;
				if (hr) return finish(round, hr, failed(hr, "simplifier"), { phase: "review", round });
				if (isNoSuggestions(review.text)) return finish(round, "no-suggestions", handedOver ? "done: simplifier stopped before suggesting anything" : "done: simplifier had no suggestions");
				suggestions = handedOver ? `${HANDOVER_NOTE}\n\n${review.text.trim()}` : review.text.trim();
			}

			o.onPhase(`apply ${round}/${maxRounds()}`);
			const apply = await turn("builder", applyPrompt(suggestions));
			const ha = halt(apply);
			if (ha) return finish(round, ha, failed(ha, "builder"), { phase: "apply", round, suggestions });
			builderMessage = apply.text;
			const hf = await followUps();
			if (hf) return finish(round, hf, failed(hf, "builder"), { phase: "apply", round, suggestions });
			ran = round;
		}
		return finish(ran, "max-rounds", `done: ran ${ran} round${ran === 1 ? "" : "s"}`);
	} finally {
		o.signal?.removeEventListener("abort", onAbort);
	}
}
