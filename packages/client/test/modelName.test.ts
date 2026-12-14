import { expect, test } from "bun:test";
import { modelEffortLabel, prettyModel } from "../src/modelName.ts";

test("prettyModel names full ids and aliases", () => {
	expect(prettyModel("claude-sonnet-5-5")).toBe("Sonnet 5.5");
	expect(prettyModel("claude-opus-5-5[1m]")).toBe("Opus 5.5 (1M)");
	expect(prettyModel("sonnet")).toBe("Sonnet");
	expect(prettyModel("fable")).toBe("Fable");
	expect(prettyModel("Mythos")).toBe("Mythos");
	expect(prettyModel("opus[1m]")).toBe("Opus (1M)");
	expect(prettyModel("default")).toBe("default");
	expect(prettyModel("gemini-4-neon-high")).toBe("gemini-4-neon-high");
});

test("modelEffortLabel joins what is known", () => {
	expect(modelEffortLabel({ model: "sonnet", effort: "medium" })).toBe("Sonnet · medium");
	expect(modelEffortLabel({ model: "claude-haiku-5-5" })).toBe("Haiku 5.5");
	expect(modelEffortLabel({ effort: "high" })).toBe("high");
	expect(modelEffortLabel({})).toBe("");
});
