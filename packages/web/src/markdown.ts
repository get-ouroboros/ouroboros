// A small markdown subset (fences, headings, quotes, lists, tables, bold/italic/strike, inline code, color swatches, links), built from DOM nodes only.

import { el } from "./dom.ts";
import t from "./transcript.module.css";

export function renderRich(target: HTMLElement, text: string) {
	target.classList.add(t.rich);
	target.replaceChildren();
	// Fences open and close at the start of a line (possibly indented, e.g. inside a list item); a ``` inside a
	// sentence is not a fence. An unclosed fence (still streaming) runs to the end.
	const fence = /^([ \t]*)```[^\n`]*(?:\n|$)([\s\S]*?)(?:^[ \t]*```[ \t]*$\n?|(?![\s\S]))/gm;
	let last = 0;
	for (const m of text.matchAll(fence)) {
		blocks(target, text.slice(last, m.index));
		const indent = m[1]!;
		const code = m[2]!.replace(/\n$/, "");
		target.append(el("pre", null, indent ? code.split("\n").map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n") : code));
		last = m.index + m[0].length;
	}
	blocks(target, text.slice(last));
}

function blocks(target: HTMLElement, text: string) {
	let para: HTMLElement | null = null; // paragraph or list item that a plain following line continues
	let list: HTMLOListElement | HTMLUListElement | null = null;
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (isRow(line) && isDivider(lines[i + 1])) {
			para = list = null;
			const aligns = cells(lines[i + 1]!).map((c) => (/^:-+:$/.test(c) ? "center" : c.endsWith("-:") ? "right" : c.startsWith(":") ? "left" : ""));
			const row = (src: string, tag: "th" | "td") => {
				const tr = el("tr");
				const cs = cells(src);
				aligns.forEach((align, j) => {
					const c = tr.appendChild(el(tag));
					if (align) c.style.textAlign = align;
					inline(c, cs[j] ?? "");
				});
				return tr;
			};
			const table = el("table");
			table.appendChild(el("thead")).append(row(line, "th"));
			const body = table.appendChild(el("tbody"));
			for (i += 2; i < lines.length && isRow(lines[i]!); i++) body.append(row(lines[i]!, "td"));
			i--;
			target.appendChild(el("div", t.tableWrap)).append(table);
			continue;
		}
		if (!line.trim()) {
			para = list = null;
			continue;
		}
		if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
			para = list = null;
			target.append(el("hr"));
			continue;
		}
		const h = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
		if (h) {
			para = list = null;
			inline(target.appendChild(el(`h${Math.min(6, h[1]!.length + 2)}` as "h3")), h[2]!);
			continue;
		}
		const q = /^\s*>\s?(.*)$/.exec(line);
		if (q) {
			// Consecutive quoted lines form one blockquote, rendered as markdown itself.
			const quoted = [q[1]!];
			while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!)) quoted.push(lines[++i]!.replace(/^\s*>\s?/, ""));
			para = list = null;
			blocks(target.appendChild(el("blockquote")), quoted.join("\n"));
			continue;
		}
		const li = /^\s*([-*•]|\d+[.)])\s+(.*)$/.exec(line);
		if (li) {
			const ordered = /\d/.test(li[1]!);
			if (list?.tagName !== (ordered ? "OL" : "UL")) {
				list = target.appendChild(ordered ? el("ol") : el("ul"));
				if (list instanceof HTMLOListElement) list.start = parseInt(li[1]!, 10);
			}
			para = list.appendChild(el("li"));
			inline(para, li[2]!);
			continue;
		}
		if (para) para.append(el("br"));
		else {
			para = target.appendChild(el("p"));
			list = null;
		}
		inline(para, line.trim());
	}
}

const isRow = (line: string) => line.includes("|");
const isDivider = (line?: string) => !!line && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes("|");

/** Split a table row into trimmed cells, honouring escaped pipes and pipes inside inline code. */
function cells(line: string): string[] {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
	const out: string[] = [];
	let cur = "";
	let code = false;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === "\\" && s[i + 1] === "|") {
			cur += "|";
			i++;
		} else if (ch === "`") {
			code = !code;
			cur += ch;
		} else if (ch === "|" && !code) {
			out.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	out.push(cur.trim());
	return out;
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * Inline tokens. As in CommonMark, a code span opens with a run of backticks and closes at the next run of the
 * same length (so ``a `b` c`` works), and a run with no partner is plain text, consumed whole: otherwise the
 * second backtick of a stray `` pairs with the next span's opener and turns the rest of the line inside out.
 */
const INLINE = /(?<!`)(`+)(?!`)[^\n]+?(?<!`)\1(?!`)|`+|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+\)|https?:\/\/[^\s<>()`]*[^\s<>()`.,;:!?'"*_]|(?<![\w*])\*(?![\s*])[^*\n]+?(?<![\s*])\*(?![\w*])|(?<![\w_])_(?![\s_])[^_\n]+?(?<![\s_])_(?![\w_])/g;

function inline(target: HTMLElement, text: string) {
	let last = 0;
	for (const m of text.matchAll(INLINE)) {
		if (m.index > last) target.append(document.createTextNode(text.slice(last, m.index)));
		last = m.index + m[0].length;
		token(target, m[0], m[1]?.length);
	}
	if (last < text.length) target.append(document.createTextNode(text.slice(last)));
}

/** One INLINE match; `fence` is the backtick run length when it is a code span. */
function token(target: HTMLElement, part: string, fence: number | undefined) {
	const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part);
	if (fence) {
		let code = part.slice(fence, -fence);
		// One space padding both ends is dropped, so `` `x` `` shows `x`.
		if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
		const c = target.appendChild(el("code", null, code));
		if (HEX.test(code)) {
			const sw = el("span", t.swatch);
			sw.style.backgroundColor = code;
			sw.setAttribute("aria-hidden", "true");
			c.prepend(sw);
		}
	} else if (part.length > 4 && (/^\*\*.*\*\*$/.test(part) || /^__.*__$/.test(part))) inline(target.appendChild(el("strong")), part.slice(2, -2));
	else if (part.length > 4 && /^~~.*~~$/.test(part)) inline(target.appendChild(el("del")), part.slice(2, -2));
	else if (part.length > 2 && /^([*_]).*\1$/.test(part)) inline(target.appendChild(el("em")), part.slice(1, -1));
	else if (link) webLink(target, link[2]!, link[1]!);
	else if (/^https?:\/\/\S+$/.test(part)) webLink(target, part, part);
	else target.append(document.createTextNode(part));
}

/** Only web links are clickable; file links from the agents are shown as text. */
function webLink(target: HTMLElement, href: string, label: string) {
	const web = /^https?:\/\//.test(href);
	const a = target.appendChild(web ? el("a", t.link) : el("span", t.link));
	if (a instanceof HTMLAnchorElement) Object.assign(a, { href, target: "_blank", rel: "noopener noreferrer" });
	a.title = href;
	if (label === href) a.append(document.createTextNode(label));
	else inline(a, label);
}
