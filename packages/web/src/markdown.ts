// Markdown (markdown-it) rendered into DOM nodes only: agent text is never turned into an HTML string.

import MarkdownIt from "markdown-it";
import type { Token } from "markdown-it";
import { copyButton, el, type IconName, icon } from "./dom.ts";
import { formula, type MathMode, matchMath, mathRules } from "./math.ts";
import t from "./transcript.module.css";

/** Closed code blocks get a Copy button. `runnable: false` leaves out the shell blocks' Run and Paste buttons, for text that isn't about this session's directory. */
export function renderRich(target: HTMLElement, text: string, { runnable = true } = {}) {
	target.classList.add(t.rich);
	target.replaceChildren();
	blocks(target, md.parse(prepare(text), {}), runnable ? runCommand : undefined);
}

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

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
md.validateLink = () => true; // clickability is decided in link(); the default refuses the file: links agents write
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false }); // only URLs with a scheme, not README.md
md.disable(["lheading", "code"]); // no setext headings (a streaming "Intro:\n-" would flash one), no indented code
md.use(mathRules);

/** The end of an escaped-backtick code span opening at `start` (a single backtick), or 0. */
function escapedSpanEnd(text: string, start: number, max: number): number {
	let escaped = 0;
	let nested = 0;
	for (let j = start + 1; j < max && text[j] !== "\n"; j++) {
		if (text[j] === "\\" && text[j + 1] === "`") {
			if (++escaped === 1 && !/[^\s`]/.test(text[j + 2] ?? "")) return 0;
			if (escaped % 2 === 0 && nested % 2) return 0;
			j++;
		} else if (text[j] === "`") {
			if (!escaped) return 0; // a plain span: CommonMark pairs it
			if (escaped % 2 === 0) return text[j + 1] === "`" ? 0 : j + 1;
			nested++;
		}
	}
	return 0;
}

/**
 * Agents write code holding template literals as `` `a = \`x ${`y`}\`` ``: not CommonMark, which has no escapes in
 * code spans and would close the span at the first `\``. Where a single-backtick span's first `\`` opens something
 * (no space after it, so `` `C:\` `` and `` `\` `` stay as they are), backticks are paired as escaped ones: the span
 * runs to the bare backtick after they balance, and those in between are literal. Bare backticks inside belong to
 * nested literals and so come in pairs; an odd count means separate spans ending in `\`, as in `` `C:\`, `D:\` ``.
 */
md.inline.ruler.before("backticks", "escaped_code", (state, silent) => {
	const { src, pos } = state;
	// The backticks rule consumes whole runs, so a backtick just before `pos` is an escaped one (`\``).
	if (src[pos] !== "`" || src[pos + 1] === "`") return false;
	const end = escapedSpanEnd(src, pos, state.posMax);
	if (!end) return false;
	if (!silent) {
		let code = src.slice(pos + 1, end - 1).replaceAll("\\`", "`");
		if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1); // one space of padding on both sides is dropped
		const token = state.push("code_inline", "code", 0);
		token.markup = "`";
		token.content = code;
	}
	state.pos = end;
	return true;
});

const BULLET = /^((?:[ \t]*>[ \t]?)*[ \t]*)•(?=[ \t])/;
const DIVIDER = /^(?=.*\|)[ \t>]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const escapeBare = (span: string) => span.replace(/(?<!\\)\|/g, "\\|");
/** Text that may hold a `|` markdown-it mustn't split a table cell at. */
const SPANNED = /[`$]|\\[([]/;

/**
 * Escapes each `|` inside a code span or formula on a table row: markdown-it splits cells there, and GFM unescapes `\|`
 * in cells. Spans pair as in inline(): math, backslash escapes outside code, whole backtick runs, escaped template literals.
 */
function escapePipes(line: string): string {
	let out = "";
	for (let i = 0; i < line.length; ) {
		const math = matchMath(line, i);
		if (math) {
			out += escapeBare(line.slice(i, math.end));
			i = math.end;
			continue;
		}
		if (line[i] === "\\") {
			out += line.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (line[i] !== "`") {
			out += line[i++];
			continue;
		}
		let j = i;
		while (line[j] === "`") j++;
		const run = j - i;
		let end = run === 1 ? escapedSpanEnd(line, i, line.length) : 0;
		for (let k = j; !end && k < line.length; ) {
			if (line[k] !== "`") {
				k++;
				continue;
			}
			const from = k;
			while (line[k] === "`") k++;
			if (k - from === run) end = k;
		}
		if (!end) {
			out += line.slice(i, j); // an unmatched run is literal
			i = j;
			continue;
		}
		out += escapeBare(line.slice(i, end));
		i = end;
	}
	return out;
}

/**
 * Source fixes markdown-it has no option for: "•" at the start of a line (also in a quote) is a list bullet like "-",
 * and a `|` inside a code span or formula in a table row doesn't split the cell. A block-level parse of the fixed text
 * decides which lines are fenced code or display math (left alone, but for the opening line) and which are table rows;
 * a header line over a divider gets its pipes escaped for that parse, so a pipe in such a span doesn't hide the table.
 */
function prepare(text: string): string {
	const pipes = text.includes("|") && SPANNED.test(text);
	if (!pipes && !text.includes("•")) return text;
	const lines = text.split(/\r\n?|\n/);
	const bulleted = lines.map((l) => l.replace(BULLET, "$1-"));
	const probe = bulleted.map((l, i) => (pipes && SPANNED.test(l) && l.includes("|") && DIVIDER.test(bulleted[i + 1] ?? "") ? escapePipes(l) : l));
	const fenced = new Uint8Array(lines.length);
	const tabled = new Uint8Array(lines.length);
	const tokens: Token[] = [];
	md.block.parse(probe.join("\n"), md, {}, tokens);
	for (const tok of tokens) {
		if ((tok.type === "fence" || tok.type === "math_block") && tok.map) fenced.fill(1, tok.map[0] + 1, tok.map[1]);
		if (tok.type === "table_open" && tok.map) tabled.fill(1, tok.map[0], tok.map[1]);
	}
	return lines.map((l, i) => (fenced[i] ? l : tabled[i] && pipes ? escapePipes(bulleted[i]!) : bulleted[i]!)).join("\n");
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

const attr = (tok: Token, name: string) => String(tok.attrGet(name) ?? "");

function button(run: CommandRunner, command: string, label: string, title: string, name: IconName, submit: boolean) {
	const btn = el("button", t.codeBtn);
	btn.type = "button";
	btn.title = title;
	btn.setAttribute("aria-label", title);
	btn.append(icon(name), document.createTextNode(label));
	btn.addEventListener("click", () => run(command, submit));
	return btn;
}

function fence(parent: HTMLElement, tok: Token, run: CommandRunner | undefined) {
	const body = tok.content.replace(/\n$/, "");
	// The token spans the opening line, the body and, only if there is one, the closing fence; an unclosed fence
	// (still streaming) runs to the end of the text.
	const closed = tok.map![1] - tok.map![0] === (tok.content ? body.split("\n").length : 0) + 2;
	const lang = tok.info.trim().split(/\s+/)[0]!.toLowerCase();
	// A fence still streaming, or an empty one, has nothing worth copying or running yet.
	if (!closed || !body.trim()) {
		parent.append(el("pre", null, body));
		return;
	}
	// The text sits in its own inline span so hovering it (and not the block's padding or blank space) can hide the
	// buttons, which would otherwise cover the first line's end.
	const pre = el("pre");
	pre.append(el("span", t.codeText, body));
	const actions = el("div", t.codeActions);
	actions.append(copyButton(t.codeBtn, "Copy code", body));
	const command = run && SHELL_LANGS.has(lang) ? shellCommand(body) : "";
	if (run && command) actions.append(button(run, command, "Paste", "Paste into terminal", "prompt", false), button(run, command, "Run", "Run in terminal", "play", true));
	parent.appendChild(el("div", t.codeBlock)).append(pre, actions);
}

/** The source length of each rendered formula, by its element. */
const atomic = new WeakMap<Node, number>();
/** The source length of an element renderRich made that must be faded as one piece (a formula), else undefined. */
export const atomicLength = (node: Node): number | undefined => atomic.get(node);

function mathElement(tok: Token, mode: MathMode): HTMLElement {
	const e = formula(tok.content, mode, tok.markup);
	atomic.set(e, tok.markup.length);
	return e;
}

const BLOCK_TAGS: Record<string, "blockquote" | "ul" | "ol" | "li" | "thead" | "tbody" | "tr"> = {
	blockquote_open: "blockquote",
	bullet_list_open: "ul",
	ordered_list_open: "ol",
	list_item_open: "li",
	thead_open: "thead",
	tbody_open: "tbody",
	tr_open: "tr",
};

function blocks(target: HTMLElement, tokens: Token[], run: CommandRunner | undefined) {
	const stack = [target];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		const top = stack.at(-1)!;
		const tag = BLOCK_TAGS[tok.type];
		if (tag) {
			const e = top.appendChild(el(tag));
			if (e instanceof HTMLOListElement && attr(tok, "start")) e.start = parseInt(attr(tok, "start"), 10);
			stack.push(e);
		} else if (tok.type === "paragraph_open") {
			// A list item's first paragraph is bare (tight or loose); later ones keep their <p>.
			stack.push(tok.hidden || tokens[i - 1]?.type === "list_item_open" ? top : top.appendChild(el("p")));
		} else if (tok.type === "heading_open") {
			stack.push(top.appendChild(el(`h${Math.min(6, Number(tok.tag[1]) + 2)}` as "h3")));
		} else if (tok.type === "table_open") {
			stack.push(top.appendChild(el("div", t.tableWrap)).appendChild(el("table")));
		} else if (tok.type === "th_open" || tok.type === "td_open") {
			const c = top.appendChild(el(tok.type === "th_open" ? "th" : "td"));
			const align = /text-align:\s*(\w+)/.exec(attr(tok, "style"))?.[1];
			if (align) c.style.textAlign = align;
			stack.push(c);
		} else if (tok.nesting === -1) stack.pop();
		else if (tok.type === "inline") inline(top, tok.children ?? []);
		else if (tok.type === "fence") fence(top, tok, run);
		else if (tok.type === "math_block") top.append(mathElement(tok, "block"));
		else if (tok.type === "hr") top.append(el("hr"));
	}
}

function inline(target: HTMLElement, tokens: Token[]) {
	const stack = [target];
	let links = 0; // open links: an image inside one is just its label, not a nested link
	for (const tok of tokens) {
		const top = stack.at(-1)!;
		switch (tok.type) {
			case "text":
			case "text_special":
				top.append(document.createTextNode(tok.content));
				break;
			case "math_inline":
				top.append(mathElement(tok, tok.meta?.display ? "display" : "inline"));
				break;
			case "softbreak":
			case "hardbreak":
				top.append(el("br"));
				break;
			case "code_inline": {
				const c = top.appendChild(el("code", null, tok.content));
				if (HEX.test(tok.content)) {
					const sw = el("span", t.swatch);
					sw.style.backgroundColor = tok.content;
					sw.setAttribute("aria-hidden", "true");
					c.prepend(sw);
				}
				break;
			}
			case "strong_open":
				stack.push(top.appendChild(el("strong")));
				break;
			case "em_open":
				stack.push(top.appendChild(el("em")));
				break;
			case "s_open":
				stack.push(top.appendChild(el("del")));
				break;
			case "link_open":
				links++;
				stack.push(link(top, attr(tok, "href")));
				break;
			case "image": {
				// Never an <img> (tracking pixels): a link labelled with the alt text, or with the URL if it has none.
				const label = links ? top : link(top, attr(tok, "src"));
				if (tok.children?.length) inline(label, tok.children);
				else label.append(document.createTextNode(attr(tok, "src")));
				break;
			}
			case "strong_close":
			case "em_close":
			case "s_close":
				stack.pop();
				break;
			case "link_close":
				links--;
				stack.pop();
				break;
		}
	}
}

/** Only web links are clickable; file links from the agents are shown as text. */
function link(parent: HTMLElement, href: string): HTMLElement {
	const web = /^https?:\/\//i.test(href);
	const a = parent.appendChild(web ? el("a", t.link) : el("span", t.link));
	if (a instanceof HTMLAnchorElement) Object.assign(a, { href, target: "_blank", rel: "noopener noreferrer" });
	a.title = href;
	return a;
}
