// Tool input/output for the UI's detail view: bounded and JSON-serialisable.

const INPUT_STR_MAX = 4000;
const OUTPUT_MAX = 8000;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… (truncated ${s.length - max} chars)` : s);

/** Copy of a tool input with every string truncated; non-JSON values dropped. */
export function toolInput(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return cut(v, INPUT_STR_MAX);
	if (v === null || typeof v === "number" || typeof v === "boolean") return v;
	if (depth > 8) return undefined;
	if (Array.isArray(v)) return v.map((x) => toolInput(x, depth + 1) ?? null);
	if (typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v)) {
			const y = toolInput(x, depth + 1);
			if (y !== undefined) out[k] = y;
		}
		return out;
	}
	return undefined;
}

/** Tool result as text: content blocks flattened, JSON for anything else, truncated. */
export function toolOutput(v: unknown): string | undefined {
	const text = flatten(v);
	return text ? cut(text, OUTPUT_MAX) : undefined;
}

function flatten(v: unknown): string {
	if (v === undefined || v === null) return "";
	if (typeof v === "string") return v;
	if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join("\n");
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		if (typeof o.text === "string") return o.text; // text block
		if (o.type === "content" && o.content) return flatten(o.content); // ACP ToolCallContent
		if (o.type === "diff" && typeof o.path === "string") return `diff ${o.path}\n${typeof o.newText === "string" ? o.newText : ""}`;
		if (o.type === "image") return "[image]";
		if (o.type === "terminal") return `[terminal ${String(o.terminalId ?? "")}]`;
	}
	try {
		return JSON.stringify(v, null, 2) ?? "";
	} catch {
		return String(v);
	}
}
