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

/** A tool call's input for the UI: bounded like toolInput, except the text that is a message between agents (a
 *  subagent's task prompt, a hand-back's report), which the UI shows in full. */
export function callInput(name: string, args: Record<string, unknown>): unknown {
	const out = toolInput(args) as Record<string, unknown>;
	if (/^(Agent|Task)$/.test(name) && typeof args.prompt === "string") out.prompt = args.prompt;
	if (name === "SubagentHandback" && typeof args.message === "string") out.message = args.message;
	return out;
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

/** Tool result as text, in full: for results the UI shows as prose (a subagent's report), not as a detail. */
export function toolText(v: unknown): string | undefined {
	return flatten(v) || undefined;
}

function flatten(v: unknown): string {
	if (v === undefined || v === null) return "";
	if (typeof v === "string") return jsonString(v) ?? v;
	if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join("\n");
	if (typeof v === "object") {
		const o = v as Record<string, unknown>;
		if (typeof o.text === "string") return flatten(o.text); // text block
		if (o.type === "content" && o.content) return flatten(o.content); // ACP ToolCallContent
		if (o.type === "diff" && typeof o.path === "string") return `diff ${o.path}\n${typeof o.newText === "string" ? o.newText : ""}`;
		if (o.type === "image") return "[image]";
		if (o.type === "terminal") return `[terminal ${String(o.terminalId ?? "")}]`;
		const r = readableObject(o, 0);
		if (r !== undefined) return r;
	}
	try {
		return JSON.stringify(v, null, 2) ?? "";
	} catch {
		return String(v);
	}
}

const TEXT_KEYS = ["text", "content", "message", "output", "result", "stdout"];
/** Status fields that may sit beside a wrapper's text without making it more than a wrapper. */
const META_KEYS = ["type", "status", "success", "isError", "exitCode", "exit_code"];

/**
 * A string that is itself JSON (as agy often returns) made readable: the text it carries when it has one,
 * otherwise pretty-printed. Undefined when the string is not a JSON object or array.
 */
function jsonString(v: string, depth = 0): string | undefined {
	const s = v.trim();
	if (depth > 4 || !/^[[{]/.test(s)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(s);
	} catch {
		return undefined;
	}
	if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
		const r = readableObject(parsed as Record<string, unknown>, depth);
		if (r !== undefined) return r;
	}
	return JSON.stringify(parsed, null, 2);
}

/** An object's readable text when it is a wrapper around one (text fields, content blocks, a single key). */
function readableObject(o: Record<string, unknown>, depth: number): string | undefined {
	const keys = Object.keys(o);
	const k = TEXT_KEYS.find((key) => typeof o[key] === "string" && (o[key] as string).trim());
	// Only unwrap when the text field is the substance, not one field among many. (agy's native ACP server
	// reports a shell result as {"output": …, "exit_code": N}; its output text already states the code.)
	if (k && keys.every((x) => TEXT_KEYS.includes(x) || META_KEYS.includes(x))) {
		const inner = o[k] as string;
		return jsonString(inner, depth + 1) ?? inner;
	}
	if (o.type === "content") return o.content ? flatten(o.content) || undefined : undefined;
	if (Array.isArray(o.content)) return undefined;
	// agy often wraps a result in a single-key object ({"output": …}): show just the value.
	if (keys.length === 1) return unwrapValue(o[keys[0]!], depth);
	return undefined;
}

/** A lone JSON value made readable: strings as themselves (or their own JSON, unwrapped), others pretty-printed. */
function unwrapValue(v: unknown, depth: number): string {
	return typeof v === "string" ? (jsonString(v, depth + 1) ?? v) : JSON.stringify(v, null, 2);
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
	if (rest.length === 1) return cut(unwrapValue(rest[0]![1], 0), OUTPUT_MAX) || undefined;
	const lines = rest.map(([k, v]) => {
		const s = typeof v === "string" ? v : flatten(v);
		return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
	});
	return toolOutput(lines.join("\n"));
}
