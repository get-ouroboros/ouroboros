// Model fallback chains: when a turn fails because the model is unavailable to this account (not permitted,
// not found, overloaded, refused) before producing any output, move to the next model and retry the turn.

/** Whether an error means the model itself can't serve requests for us, so another model might. */
export function isModelUnavailable(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return (
		/\b(model_not_found|not_found_error|permission_error|overloaded_error|overloaded|invalid model)\b/i.test(msg) ||
		/model[^\n]*\b(not (found|available|allowed|permitted|supported)|unavailable|does not exist|may not exist|not have access|no access|refus)/i.test(msg) ||
		/(not (allowed|permitted|authorized)|no access|do not have access|does not have access)[^\n]*\bmodel\b/i.test(msg)
	);
}

/**
 * Runs a turn on `model`, walking `fallbacks` in order while attempts fail with a model-unavailable error
 * before producing output. onSwitch is told each hop so the caller can remember it and notify the user.
 */
export async function runWithFallback<T>(
	model: string,
	fallbacks: readonly string[],
	run: (model: string, produced: () => void) => Promise<T>,
	onSwitch: (from: string, to: string, err: Error) => void,
): Promise<T> {
	const chain = [model, ...fallbacks];
	for (let i = 0; ; i++) {
		let output = false;
		try {
			return await run(chain[i]!, () => (output = true));
		} catch (err) {
			const next = chain[i + 1];
			if (output || next === undefined || !isModelUnavailable(err)) throw err;
			onSwitch(chain[i]!, next, err instanceof Error ? err : new Error(String(err)));
		}
	}
}
