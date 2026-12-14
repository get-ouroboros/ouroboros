// Builds thinking-block signatures the way the API does, for tests.
export const varint = (n: number) => {
	const out: number[] = [];
	for (; n >= 0x80; n = Math.floor(n / 128)) out.push((n % 128) | 0x80);
	return [...out, n];
};
/** A length-delimited protobuf field. */
export const field = (num: number, bytes: number[] | Uint8Array) => [...varint(num * 8 + 2), ...varint(bytes.length), ...bytes];
export const str = (s: string) => [...new TextEncoder().encode(s)];
/** A signature as the API builds it: kind in field 8 of field 1 of field 2. */
export const sign = (kind: string, extra: number[] = []) => Buffer.from(field(2, field(1, [...field(8, str(kind)), ...extra]))).toString("base64");
