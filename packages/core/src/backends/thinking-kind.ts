// Tells a thinking block's private reasoning from "narration": prose the agent wrote for the user before a tool call
// in the same response. The API returns narration as a thinking block whose text is a one-line server summary; only
// the block's signature says which it is.
//
// The signature is base64 of a protobuf message. Its length-delimited field 2 holds a message whose field 1 holds a
// message whose field 8 is a UTF-8 string: "thinking" or "narration". This follows the Claude Code CLI: the whole
// buffer must parse (anything else is invalid), the last occurrence of a field wins, and any failure yields undefined
// (so an unknown signature is never taken for narration).

type Field = { num: number; bytes?: Uint8Array };

/** Reads a base-128 varint at `pos`; undefined when truncated or longer than 10 bytes. */
function varint(buf: Uint8Array, pos: number): { value: number; next: number } | undefined {
	let value = 0;
	for (let i = 0; i < 10 && pos + i < buf.length; i++) {
		const b = buf[pos + i]!;
		value += (b & 0x7f) * 2 ** (7 * i);
		if (!(b & 0x80)) return { value, next: pos + i + 1 };
	}
	return undefined;
}

/** The fields of a protobuf message (only length-delimited ones keep their bytes); undefined if it is malformed. */
function parse(buf: Uint8Array): Field[] | undefined {
	const fields: Field[] = [];
	let pos = 0;
	while (pos < buf.length) {
		const tag = varint(buf, pos);
		if (!tag) return undefined;
		pos = tag.next;
		const num = Math.floor(tag.value / 8);
		const wire = tag.value % 8;
		if (wire === 0) {
			const v = varint(buf, pos);
			if (!v) return undefined;
			pos = v.next;
			fields.push({ num });
		} else if (wire === 1 || wire === 5) {
			pos += wire === 1 ? 8 : 4;
			if (pos > buf.length) return undefined;
			fields.push({ num });
		} else if (wire === 2) {
			const len = varint(buf, pos);
			if (!len || len.next + len.value > buf.length) return undefined;
			fields.push({ num, bytes: buf.subarray(len.next, len.next + len.value) });
			pos = len.next + len.value;
		} else return undefined;
	}
	return fields;
}

/** The last length-delimited field `num` of the message `buf`. */
function last(buf: Uint8Array, num: number): Uint8Array | undefined {
	return parse(buf)?.findLast((f) => f.num === num && f.bytes)?.bytes;
}

/** What a thinking block's signature says it is ("thinking" or "narration"); undefined when it can't be read. */
export function thinkingKind(signature: string | undefined): string | undefined {
	if (!signature) return undefined;
	try {
		let buf: Uint8Array | undefined = Buffer.from(signature, "base64");
		for (const num of [2, 1, 8]) {
			buf = buf && last(buf, num);
			if (!buf) return undefined;
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return undefined;
	}
}

export const isNarration = (signature: string | undefined): boolean => thinkingKind(signature) === "narration";
