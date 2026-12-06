import { expect, test } from "bun:test";
import { isUnknownTypeRejection, outdatedText } from "../src/outdated.ts";

test("only an unknown-message-type rejection counts as an outdated server", () => {
	expect(isUnknownTypeRejection('Unknown message type "active".')).toBe(true);
	expect(isUnknownTypeRejection("Not connected.")).toBe(false);
	expect(isUnknownTypeRejection('Bad Unknown message type "x"')).toBe(false);
});

test("the notice suggests /restart only when the server supports it", () => {
	expect(outdatedText(true)).toContain("/restart");
	expect(outdatedText(false)).toContain("restart Ouroboros");
});
