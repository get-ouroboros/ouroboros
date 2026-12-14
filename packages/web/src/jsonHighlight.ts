// Pure JSON text helpers for the tool-call detail view (no DOM, so they are unit tested).

export type JsonToken = { text: string; kind?: "key" | "str" | "num" | "lit" };

/** The text to show for a value, pretty-printed when it is (or holds) JSON. */
export function toJsonText(value: unknown): { text: string; json: boolean } {
	if (typeof value === "string") {
		if (/^\s*[{[]/.test(value)) {
			try {
				return { text: JSON.stringify(JSON.parse(value), null, 2), json: true };
			} catch {
				// not JSON after all
			}
		}
		return { text: value, json: false };
	}
	try {
		const text = JSON.stringify(value, null, 2);
		if (text !== undefined) return { text, json: true };
	} catch {
		// circular or otherwise unserialisable
	}
	return { text: String(value), json: false };
}

const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Splits JSON text into plain and highlighted pieces; the pieces concatenate back to the input. */
export function tokenizeJson(text: string): JsonToken[] {
	const out: JsonToken[] = [];
	let last = 0;
	for (const m of text.matchAll(TOKEN)) {
		if (m.index > last) out.push({ text: text.slice(last, m.index) });
		if (m[1] !== undefined) {
			if (m[2] !== undefined) {
				out.push({ text: m[1], kind: "key" }, { text: m[2] });
			} else out.push({ text: m[1], kind: "str" });
		} else out.push({ text: m[0], kind: /^[tfn]/.test(m[0]) ? "lit" : "num" });
		last = m.index + m[0].length;
	}
	if (last < text.length) out.push({ text: text.slice(last) });
	return out;
}
