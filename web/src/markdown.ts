// A small markdown subset (fences, headings, lists, bold, inline code, links), built from DOM nodes only.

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
	for (const line of text.split("\n")) {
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

function inline(target: HTMLElement, text: string) {
	for (const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\))/)) {
		if (!part) continue;
		const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
		if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) target.append(el("code", null, part.slice(1, -1)));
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
