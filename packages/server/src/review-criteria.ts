// Review criteria shared by the loop's review prompt and the Claude simplifier's reviewer subagent.

/** What a correctness review looks for and how each issue is reported; follows "correctness: ". */
export const CORRECTNESS_CHECK =
	"look for bugs: behaviour that is wrong for the task, logic errors, unhandled edge cases or inputs, broken error " +
	"handling, races, wrong use of an API or type, regressions in callers of the changed code, and missing or wrong " +
	"tests for the change. Report only issues you have verified by reading the code, each with its file and line, a " +
	"concrete failure scenario (input or state, and the wrong result) and the fix. No style nitpicks.";
