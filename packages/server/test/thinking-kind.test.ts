import { expect, test } from "bun:test";
import { isNarration, thinkingKind } from "../src/backends/thinking-kind.ts";
import { field, sign, str, varint } from "./signature.ts";

test("reads the kind from the nested field", () => {
	expect(thinkingKind(sign("narration"))).toBe("narration");
	expect(thinkingKind(sign("thinking"))).toBe("thinking");
	expect(isNarration(sign("narration"))).toBe(true);
	expect(isNarration(sign("thinking"))).toBe(false);
});

test("skips other wire types and lets the last occurrence win", () => {
	const extra = [...varint(1 * 8 + 0), 5, ...varint(3 * 8 + 1), 0, 0, 0, 0, 0, 0, 0, 0, ...varint(4 * 8 + 5), 0, 0, 0, 0, ...field(8, str("narration"))];
	expect(thinkingKind(sign("thinking", extra))).toBe("narration");
});

test("anything unreadable is not narration", () => {
	for (const s of [undefined, "", "!!!not base64!!!", "Zm9v", Buffer.from([0x0b]).toString("base64"), Buffer.from(field(2, [10, 99, 1])).toString("base64"), Buffer.from(field(2, field(1, field(8, [0xff, 0xfe])))).toString("base64"), Buffer.from(field(1, field(1, field(8, str("narration"))))).toString("base64")]) {
		expect(isNarration(s)).toBe(false);
	}
	// a trailing truncated field invalidates the whole message
	expect(thinkingKind(sign("narration", [0x42, 5, 1]))).toBeUndefined();
});
