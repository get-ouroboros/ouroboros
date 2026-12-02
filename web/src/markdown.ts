// A small markdown subset (fences, headings, lists, tables, bold, inline code, color swatches, links), built from DOM nodes only.

import { el } from "./dom.ts";
import t from "./transcript.module.css";

export function renderRich(target: HTMLElement, text: string) {
	target.replaceChildren();
	const fence = /```[^\n]*\n?([\s\S]*?)(?:```|$)/g;
	let last = 0;
	for (const m of text.matchAll(fence)) {
		blocks(target, text.slice(last, m.index));
		target.append(el("pre", null, m[1]!.replace(/\n$/, "")));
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
		const h = /^(#{1,4})\s+(.*)$/.exec(line);
		if (h) {
			para = list = null;
			inline(target.appendChild(el(`h${h[1]!.length + 2}` as "h3")), h[2]!);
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

function inline(target: HTMLElement, text: string) {
	for (const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\))/)) {
		if (!part) continue;
		const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
		if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
			const code = part.slice(1, -1);
			const c = target.appendChild(el("code", null, code));
			if (HEX.test(code)) {
				const sw = el("span", t.swatch);
				sw.style.backgroundColor = code;
				sw.setAttribute("aria-hidden", "true");
				c.prepend(sw);
			}
		}
		else if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) inline(target.appendChild(el("strong")), part.slice(2, -2));
		else if (link) {
			// Only web links are clickable; file links from the agents are shown as text.
			const href = link[2]!;
			const web = /^https?:\/\//.test(href);
			const a = target.appendChild(web ? el("a", t.link) : el("span", t.link));
			if (a instanceof HTMLAnchorElement) Object.assign(a, { href, target: "_blank", rel: "noopener noreferrer" });
			a.title = href;
			inline(a, link[1]!);
		} else target.append(document.createTextNode(part));
	}
}
