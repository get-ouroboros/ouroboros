// Review criteria shared by the loop's review prompt and the Claude simplifier's reviewer subagent.

/** What a correctness review looks for and how each issue is reported; follows "correctness: ". */
export const CORRECTNESS_CHECK =
	"look for bugs: behaviour that is wrong for the task, logic errors, unhandled edge cases or inputs, broken error " +
	"handling, races, wrong use of an API or type, regressions in callers of the changed code, and missing or wrong " +
	"tests for the change. Report only issues you have verified by reading the code, each with its file and line, a " +
	"concrete failure scenario (input or state, and the wrong result) and the fix. No style nitpicks.";

/** Design issues a tool rarely catches on its own: imports across layer boundaries, and types that allow illegal states. */
export const DESIGN_CHECK =
	"Also flag two design issues in the code that changed. Boundaries: an import that crosses the project's layers or " +
	"package boundaries the wrong way, such as a lower layer or shared package importing a higher one, or client code " +
	"importing server code; work out the intended layering from the existing imports, and suggest moving the code " +
	"to the layer it belongs in rather than exempting the import. Illegal states: a type that allows combinations " +
	"the code must never see, such as independent booleans or optional fields that are only valid together, or a " +
	"status with fields that only some statuses have; suggest a discriminated union, an enum or a required field " +
	"so the type rules the bad state out, and name the bad state it allows. List these with the simplifications.";
