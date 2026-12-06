// A small markdown subset (fences, headings, quotes, lists, tables, bold/italic/strike, inline code, color swatches, links), built from DOM nodes only.

import { el, type IconName, icon } from "./dom.ts";
import t from "./transcript.module.css";

/** `runnable: false` leaves out the shell blocks' Run and Paste buttons, for text that isn't about this session's directory. */
export function renderRich(target: HTMLElement, text: string, { runnable = true } = {}) {
	target.classList.add(t.rich);
	target.replaceChildren();
	blocks(target, text, runnable ? runCommand : undefined);
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const FENCE = /^([ \t]*)(`{3,})([^\n`]*)$/;

/** Fence languages whose code blocks get Run and Paste buttons. */
const SHELL_LANGS = new Set(["sh", "bash", "zsh", "shell", "ksh", "fish", "console", "shell-session", "shellsession", "terminal", "pwsh", "powershell", "ps1"]);

/** Puts a command in the terminal; `submit` presses Enter after it (Run), otherwise it waits there to be edited (Paste). */
export type CommandRunner = (command: string, submit: boolean) => void;

let runCommand: CommandRunner | undefined;
/** Sets what a code block's Run and Paste buttons do; without one, no buttons are shown. */
export function setCommandRunner(run: CommandRunner | undefined) {
	runCommand = run;
}

const PROMPT = /^[$%] /;
/** Ends in a line continuation: an odd number of backslashes. */
const continues = (line: string) => /(?:^|[^\\])(?:\\\\)*\\$/.test(line);

/**
 * The command to run for a shell block. A session transcript (its first line, after any `#` comments, starts with a
 * `$ ` or `% ` prompt) runs only its prompt lines, with their `\` continuations; the rest is output. Anything else,
 * such as a script whose heredoc holds a `$ ` line, runs whole.
 */
export function shellCommand(code: string): string {
	const lines = code.split("\n");
	const first = lines.find((l) => l.trim() && !l.trimStart().startsWith("#"));
	if (!first || !PROMPT.test(first)) return code.trim();
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!PROMPT.test(lines[i]!)) continue;
		out.push(lines[i]!.slice(2));
		while (continues(out.at(-1)!) && i + 1 < lines.length) out.push(lines[++i]!.replace(/^> /, ""));
	}
	return out.join("\n").trim();
}

/** An open list level: the list, its current item and the marker's column. */
type Level = { list: HTMLOListElement | HTMLUListElement; li: HTMLElement; indent: number };

function blocks(target: HTMLElement, text: string, run: CommandRunner | undefined) {
	let para: HTMLElement | null = null; // paragraph or list item that a plain following line continues
	const stack: Level[] = []; // open (possibly nested) lists, outermost first
	// Where an indented block goes: into the deepest open item whose text it is indented under, else the top level.
	const container = (indent: number) => {
		while (stack.length && indent < stack.at(-1)!.indent + 2) stack.pop();
		return stack.at(-1)?.li ?? target;
	};
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const f = FENCE.exec(line);
		if (f) {
			// Fences open and close at the start of a line (possibly indented, e.g. inside a list item); a ``` inside
			// a sentence is not a fence. An unclosed fence (still streaming) runs to the end.
			const indent = f[1]!;
			const close = new RegExp(`^[ \\t]*${f[2]}\`*[ \\t]*$`);
			const code: string[] = [];
			for (i++; i < lines.length && !close.test(lines[i]!); i++) code.push(lines[i]!);
			const closed = i < lines.length;
			para = null;
			const body = code.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart())).join("\n");
			const pre = el("pre", null, body);
			const lang = f[3]!.trim().split(/\s+/)[0]!.toLowerCase();
			const command = closed && run && SHELL_LANGS.has(lang) ? shellCommand(body) : "";
			if (!command || !run) {
				container(indent.length).append(pre);
				continue;
			}
			const wrap = el("div", t.codeBlock);
			const actions = el("div", t.codeActions);
			const button = (label: string, title: string, name: IconName, submit: boolean) => {
				const btn = el("button", t.codeBtn);
				btn.type = "button";
				btn.title = title;
				btn.setAttribute("aria-label", title);
				btn.append(icon(name), document.createTextNode(label));
				btn.addEventListener("click", () => run(command, submit));
				return btn;
			};
			actions.append(button("Paste", "Paste into terminal", "prompt", false), button("Run", "Run in terminal", "play", true));
			wrap.append(pre, actions);
			container(indent.length).append(wrap);
			continue;
		}
		if (isRow(line) && isDivider(lines[i + 1])) {
			para = null;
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
			container(indentOf(line)).appendChild(el("div", t.tableWrap)).append(table);
			continue;
		}
		if (!line.trim()) {
			// A blank line ends the paragraph; a list stays open for indented content or the next item.
			para = null;
			continue;
		}
		if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
			para = null;
			stack.length = 0;
			target.append(el("hr"));
			continue;
		}
		const h = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
		if (h) {
			para = null;
			stack.length = 0;
			inline(target.appendChild(el(`h${Math.min(6, h[1]!.length + 2)}` as "h3")), h[2]!);
			continue;
		}
		const q = /^(\s*)>\s?(.*)$/.exec(line);
		if (q) {
			// Consecutive quoted lines form one blockquote, rendered as markdown itself.
			const quoted = [q[2]!];
			while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1]!)) quoted.push(lines[++i]!.replace(/^\s*>\s?/, ""));
			para = null;
			blocks(container(q[1]!.length).appendChild(el("blockquote")), quoted.join("\n"), run);
			continue;
		}
		const li = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line);
		if (li) {
			const indent = li[1]!.length;
			const ordered = /\d/.test(li[2]!);
			while (stack.length && stack.at(-1)!.indent > indent) stack.pop(); // close deeper levels
			let top = stack.at(-1);
			if (!top || top.indent !== indent || top.list.tagName !== (ordered ? "OL" : "UL")) {
				const list = container(indent).appendChild(ordered ? el("ol") : el("ul"));
				if (list instanceof HTMLOListElement) list.start = parseInt(li[2]!, 10);
				stack.push((top = { list, li: list, indent }));
			}
			top.li = para = top.list.appendChild(el("li"));
			inline(para, li[3]!);
			continue;
		}
		if (para) para.append(el("br"));
		else para = container(indentOf(line)).appendChild(el("p"));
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
	const re = new RegExp(INLINE); // own lastIndex: token() recurses into inline()
	for (let m; (m = re.exec(text)); ) {
		if (m.index > last) target.append(document.createTextNode(text.slice(last, m.index)));
		const end = m[0][0] === "`" && m[0][1] !== "`" ? escapedSpanEnd(text, m.index) : 0;
		if (end) {
			token(target, text.slice(m.index, end).replaceAll("\\`", "`"), 1);
			re.lastIndex = end;
		} else token(target, m[0], m[1]?.length);
		last = re.lastIndex;
	}
	if (last < text.length) target.append(document.createTextNode(text.slice(last)));
}

/**
 * Agents write code holding template literals as `` `a = \`x ${`y`}\`` ``: not CommonMark, which has no escapes in
 * code spans and would close the span at the first `\``. Where a single-backtick span's first `\`` opens something
 * (no space after it, so `` `C:\` `` and `` `\` `` stay as they are), backticks are paired as escaped ones: the span
 * runs to the bare backtick after they balance, and those in between are literal. Bare backticks inside belong to
 * nested literals and so come in pairs; an odd count means separate spans ending in `\`, as in `` `C:\`, `D:\` ``.
 * `start` is a single-backtick opener. Returns the end, or 0.
 */
function escapedSpanEnd(text: string, start: number): number {
	let escaped = 0;
	let nested = 0;
	for (let j = start + 1; j < text.length && text[j] !== "\n"; j++) {
		if (text[j] === "\\" && text[j + 1] === "`") {
			if (++escaped === 1 && !/[^\s`]/.test(text[j + 2] ?? "")) return 0;
			if (escaped % 2 === 0 && nested % 2) return 0;
			j++;
		} else if (text[j] === "`") {
			if (!escaped) return 0; // a plain span: the regex already paired it
			if (escaped % 2 === 0) return text[j + 1] === "`" ? 0 : j + 1;
			nested++;
		}
	}
	return 0;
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
