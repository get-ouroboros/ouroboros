// LaTeX math in markdown: `$…$`, `$$…$$`, `\(…\)` and `\[…\]`, rendered to MathML DOM nodes by Temml.

import type { MarkdownIt } from "markdown-it";
import temml from "temml";
// Stretchy delimiters, matrix spacing and the like, with the system's math font.
import "temml/dist/Temml-Local.css";
import { el } from "./dom.ts";
import t from "./transcript.module.css";

export interface MathSpan {
	/** Just past the closing delimiter. */
	end: number;
	tex: string;
	display: boolean;
}

/** Where `close` next appears unescaped in `src` from `from`, or -1. */
function findClose(src: string, close: string, from: number, max: number): number {
	for (let i = from; i <= max - close.length; i++) {
		if (src.startsWith(close, i)) return i;
		if (src[i] === "\\") i++;
	}
	return -1;
}

/**
 * The math starting at `start`, or null. Agents write dollars for money and shell variables too, so a single `$` only
 * counts when both ends look like math's: the first later `$` is the only closer considered. A backtick rules math
 * out, so code spans win.
 */
export function matchMath(src: string, start: number, max = src.length): MathSpan | null {
	let open: string;
	let close: string;
	if (src[start] === "\\" && (src[start + 1] === "(" || src[start + 1] === "[")) {
		open = src.slice(start, start + 2);
		close = open === "\\(" ? "\\)" : "\\]";
	} else if (src[start] === "$") {
		open = close = src[start + 1] === "$" ? "$$" : "$";
		if (open === "$") {
			// Not inside a word ("US$5") or after a `$`, unless that one is an escaped, literal dollar.
			const prev = src[start - 1] ?? "";
			if (/\w/.test(prev) || (prev === "$" && src[start - 2] !== "\\")) return null;
			if (/^[\s)\]}/,;]/.test(src[start + 1] ?? "")) return null;
		}
	} else return null;
	const from = start + open.length;
	const at = findClose(src, close, from, max);
	if (at < 0) return null;
	const tex = src.slice(from, at);
	if (!tex.trim() || tex.includes("`") || /\n[ \t]*\n/.test(tex)) return null;
	// Only bars: a table's "|$|$|", not a formula.
	if (open === "$" && /^\|+$/.test(tex)) return null;
	if (open === "$" && !validDollars(tex, src[at + 1] ?? "")) return null;
	return { end: at + close.length, tex, display: open === "$$" || open === "\\[" };
}

/** Whether a `$…$` holding `tex`, followed by the character `after`, is math. */
function validDollars(tex: string, after: string): boolean {
	if (tex.indexOf("\n") !== tex.lastIndexOf("\n") || /[\d{($]/.test(after)) return false;
	if (/\s$/.test(tex)) {
		// "$L = $ NLL": a short formula left open at its `=`, with no words in it but TeX commands.
		return /=[ \t]+$/.test(tex) && tex.length <= 30 && !/\n|[A-Za-z]{2}/.test(tex.replace(/\\[A-Za-z]+/g, "")) && !/[\p{L}_\\]/u.test(after);
	}
	// "$n$th" is math, "$HOME/$PATH" is not.
	return !/[\p{L}_]/u.test(after) || /[\p{L}\p{N}_)\]}]$/u.test(tex);
}

/** Adds the math tokens `math_inline` and `math_block`, with the TeX in `content` and the source in `markup`. An inline one in display style has `meta.display`. */
export function mathRules(md: MarkdownIt) {
	// Before "escape", which would take the backslash of `\(`.
	md.inline.ruler.before("escape", "math", (state, silent) => {
		const math = matchMath(state.src, state.pos, state.posMax);
		if (!math) return false;
		if (!silent) {
			const token = state.push("math_inline", "math", 0);
			token.content = math.tex;
			token.markup = state.src.slice(state.pos, math.end);
			token.meta = { display: math.display };
		}
		state.pos = math.end;
		return true;
	});
	// A display formula on lines of its own, so that lines such as "- b" or "= c" in it aren't read as markdown.
	md.block.ruler.before(
		"table",
		"math_block",
		(state, startLine, endLine, silent) => {
			if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
			const start = state.bMarks[startLine]! + state.tShift[startLine]!;
			const open = state.src.slice(start, start + 2);
			if (open !== "$$" && open !== "\\[") return false;
			const close = open === "$$" ? "$$" : "\\]";
			for (let line = startLine; line < endLine; line++) {
				const from = line === startLine ? start + 2 : state.bMarks[line]! + state.tShift[line]!;
				const max = state.eMarks[line]!;
				// Text indented less than the list item holding the formula ends the item, and so the formula.
				if (from < max && line > startLine && state.sCount[line]! < state.blkIndent) return false;
				const at = findClose(state.src, close, from, max);
				if (at < 0) continue;
				// Text after the closer: the inline rule's to handle.
				if (state.src.slice(at + 2, max).trim()) return false;
				const source = state.getLines(startLine, line + 1, state.blkIndent, false).trim();
				const tex = source.slice(2, -2);
				if (!tex.trim() || tex.includes("`")) return false;
				if (!silent) {
					const token = state.push("math_block", "math", 0);
					token.block = true;
					token.content = tex;
					token.markup = source;
					token.map = [startLine, line + 1];
					state.line = line + 1;
				}
				return true;
			}
			return false; // unclosed (still streaming): literal text
		},
		{ alt: ["paragraph", "reference", "blockquote", "list"] },
	);
}

/** Rendered MathML (null: not valid TeX) by display style and source; the streaming reveal re-renders every frame. */
const cache = new Map<string, Node | null>();
const CACHE_SIZE = 1000;

// oxlint-disable-next-line no-underscore-dangle
const toTree = temml.__renderToMathMLTree;

function typeset(tex: string, display: boolean): Node | null {
	// `\ref` would make a link into the page even untrusted.
	if (tex.length > 10_000 || /\\(?:eq)?ref(?![A-Za-z])/.test(tex)) return null;
	try {
		// The tree rather than render(): that one is disabled for good if the document it loaded in was in quirks mode.
		return toTree(tex, { displayMode: display, throwOnError: true, trust: false, maxSize: [25, 200], maxExpand: 1000, wrap: "tex" }).toNode();
	} catch {
		return null;
	}
}

/** How a formula is set: in a line of text, in display style within a paragraph, or in display style on lines of its own. */
export type MathMode = "inline" | "display" | "block";

/** An element showing a formula: a `div` in block mode, else a `span`. TeX that doesn't parse shows as its source. */
export function formula(tex: string, mode: MathMode, source: string): HTMLElement {
	const display = mode !== "inline";
	const key = `${display ? "D" : "I"}${tex}`;
	let math = cache.get(key);
	if (math === undefined) {
		if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
		cache.set(key, (math = typeset(tex, display)));
	}
	const wrap = el(mode === "block" ? "div" : "span", math ? (display ? t.mathDisplay : null) : t.mathSource);
	if (math) wrap.append(math.cloneNode(true));
	else wrap.textContent = source;
	return wrap;
}
