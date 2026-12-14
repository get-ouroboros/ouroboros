import { expect, test } from "bun:test";
import { stageTab } from "../src/loopStage.ts";

const none = new Set<string>();

test("follows the builder handing over to the simplifier, and back", () => {
	expect(stageTab(new Set(["builder"]), ["simplifier"], true, "builder")).toBe("simplifier");
	expect(stageTab(new Set(["simplifier"]), ["builder"], true, "simplifier")).toBe("builder");
});

test("stays outside a loop", () => {
	expect(stageTab(none, ["simplifier"], false, "builder")).toBeUndefined();
});

test("stays when the started agent is already on show", () => {
	expect(stageTab(none, ["builder"], true, "builder")).toBeUndefined();
});

test("stays when no turn started, or more than one did", () => {
	expect(stageTab(new Set(["simplifier"]), ["simplifier"], true, "builder")).toBeUndefined();
	expect(stageTab(new Set(["builder"]), [], true, "simplifier")).toBeUndefined();
	expect(stageTab(none, ["builder", "simplifier"], true, undefined)).toBeUndefined();
});
