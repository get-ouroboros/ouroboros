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

/**
 * The human description a tool call carries in its input (e.g. Bash's or Agent's `description`), on one line.
 * Undefined when there is none or it only repeats the row's summary.
 */
export function toolDescription(input: unknown, summary?: string): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const d = (input as Record<string, unknown>).description;
	if (typeof d !== "string") return undefined;
	const s = d.replace(/\s+/g, " ").trim();
	if (!s || Boolean(summary && (summary.endsWith("…") ? s.startsWith(summary.slice(0, -1)) : s === summary))) return undefined;
	return s.length > 200 ? `${s.slice(0, 199)}…` : s;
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

/**
 * agy reports some tool results as a JSON object (as rawOutput/rawInput, or as the text of a content block)
 * carrying a human `toolSummary`. Returns that object, or undefined when there is none.
 */
export function agyToolJson(v: unknown, depth = 0): Record<string, unknown> | undefined {
	if (v === undefined || v === null || depth > 4) return undefined;
	if (typeof v === "string") {
		const s = v.trim();
		if (!s.startsWith("{")) return undefined;
		try {
			return agyToolJson(JSON.parse(s), depth + 1);
		} catch {
			return undefined;
		}
	}
	if (Array.isArray(v)) {
		for (const x of v) {
			const o = agyToolJson(x, depth + 1);
			if (o) return o;
		}
		return undefined;
	}
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		if (typeof o.toolSummary === "string" && o.toolSummary.trim()) return o;
		if (typeof o.text === "string") return agyToolJson(o.text, depth + 1);
		if (o.type === "content" && o.content) return agyToolJson(o.content, depth + 1);
		for (const k of ["output", "result"]) if (k in o) return agyToolJson(o[k], depth + 1);
	}
	return undefined;
}

/** The rest of an agy tool JSON (without `toolSummary`) as readable "key: value" text. */
export function agyToolOutput(o: Record<string, unknown>): string | undefined {
	const rest = Object.entries(o).filter(([k, v]) => k !== "toolSummary" && v !== undefined && v !== null && v !== "");
	if (!rest.length) return undefined;
	if (rest.length === 1 && typeof rest[0]![1] === "string") return toolOutput(rest[0]![1]);
	const lines = rest.map(([k, v]) => {
		const s = typeof v === "string" ? v : flatten(v);
		return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
	});
	return toolOutput(lines.join("\n"));
}
