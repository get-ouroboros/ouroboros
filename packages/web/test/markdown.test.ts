import { describe, expect, test } from "bun:test";

// A minimal DOM, enough for markdown.ts, serialised to compact HTML-like text for assertions.
class Text {
	constructor(public data: string) {}
	get out(): string {
		return this.data;
	}
	get text(): string {
		return this.data;
	}
	cloneNode() {
		return new Text(this.data);
	}
}
class Elem {
	children: (Elem | Text)[] = [];
	className = "";
	style: Record<string, string> = {};
	attrs: Record<string, string> = {};
	type = "";
	title = "";
	listeners: Record<string, () => void> = {};
	constructor(public tagName: string) {}
	set textContent(v: string) {
		this.children = [new Text(v)];
	}
	append(...n: (Elem | Text)[]) {
		this.children.push(...n);
	}
	appendChild<T extends Elem | Text>(n: T): T {
		// A fragment hands over its children.
		this.children.push(...(n instanceof Fragment ? n.children : [n]));
		return n;
	}
	prepend(n: Elem | Text) {
		this.children.unshift(n);
	}
	replaceChildren() {
		this.children = [];
	}
	setAttribute(k: string, v: string) {
		this.attrs[k] = v;
	}
	addEventListener(ev: string, fn: () => void) {
		this.listeners[ev] = fn;
	}
	get classList() {
		return { add: (c: string) => (this.className = `${this.className} ${c}`.trim()) };
	}
	get text(): string {
		return this.children.map((c) => c.text).join("");
	}
	/** Deep, as math.ts asks for. */
	cloneNode(): Elem {
		const e = new Elem(this.tagName);
		Object.assign(e, { className: this.className, style: { ...this.style }, attrs: { ...this.attrs } });
		e.children = this.children.map((c) => c.cloneNode());
		return e;
	}
	get out(): string {
		const tag = this.tagName.toLowerCase();
		if (tag === "svg" || tag === "path") return "";
		// A formula's MathML as just its characters; `<math block>` in display style.
		if (tag === "math") return `<math${this.attrs.display ? " block" : ""}>${this.text}</math>`;
		return `<${tag}>${this.children.map((c) => c.out).join("")}</${tag}>`;
	}
}
class Fragment extends Elem {}
class OList extends Elem {}
class UList extends Elem {}
class Anchor extends Elem {}
const g = globalThis as Record<string, unknown>;
g.HTMLOListElement ??= OList;
g.HTMLUListElement ??= UList;
g.HTMLAnchorElement ??= Anchor;
g.document = Object.assign((g.document as object | undefined) ?? { title: "Ouroboros" }, {
	createElement: (tag: string) => (tag === "ol" ? new OList("OL") : tag === "ul" ? new UList("UL") : tag === "a" ? new Anchor("A") : new Elem(tag.toUpperCase())),
	createElementNS: (_ns: string, tag: string) => new Elem(tag),
	createTextNode: (s: string) => new Text(s),
	createDocumentFragment: () => new Fragment("#fragment"),
});
const { renderRich, setCommandRunner, shellCommand } = await import("../src/markdown.ts");

const render = (md: string) => {
	const root = new Elem("DIV");
	renderRich(root as unknown as HTMLElement, md);
	return root.children.map((c) => c.out).join("");
};

describe("inline code spans", () => {
	test("single backticks", () => {
		expect(render("run `bun test` now")).toBe("<p>run <code>bun test</code> now</p>");
	});

	test("a double-backtick span may contain single backticks", () => {
		expect(render("use ``a `b` c`` here")).toBe("<p>use <code>a `b` c</code> here</p>");
		expect(render("`` `x` ``")).toBe("<p><code>`x`</code></p>");
	});

	// Regression: the simplifier (agy) in session c7a0a63e838f wrote a span with a template literal inside it,
	// closed by a stray ``. Its second backtick used to pair with the next span's opener, so every later span
	// on the line flipped: "), drop " became code and `APP_ID` became plain text.
	test("an unmatched backtick run is literal and does not shift later spans", () => {
		const md =
			'Have `storageKey` strip a leading `"ouroboros."` for non-default apps (`APP_ID === "ouroboros" ? key : `${APP_ID}.${key.replace(/^ouroboros\\./, "")}``), drop the `APP_ID` and `DEFAULT_APP` exports from `store.ts`.';
		expect(render(md)).toBe(
			'<p>Have <code>storageKey</code> strip a leading <code>"ouroboros."</code> for non-default apps (<code>APP_ID === "ouroboros" ? key : </code>${APP_ID}.${key.replace(/^ouroboros./, "")}``), drop the <code>APP_ID</code> and <code>DEFAULT_APP</code> exports from <code>store.ts</code>.</p>',
		);
	});

	test("an unclosed span (still streaming) stays literal", () => {
		expect(render("a `partial")).toBe("<p>a `partial</p>");
		expect(render("a ``b` c")).toBe("<p>a ``b` c</p>");
	});

	test("a span holding an escaped template literal stays one span", () => {
		const md =
			'compute it in `findingPrepare.title = why ?? \\`Start a reporter for ${n === 1 ? "the checked finding" : `each of the ${n} checked findings`}\\``. Since `syncLive()` now';
		expect(render(md)).toBe(
			'<p>compute it in <code>findingPrepare.title = why ?? `Start a reporter for ${n === 1 ? "the checked finding" : `each of the ${n} checked findings`}`</code>. Since <code>syncLive()</code> now</p>',
		);
		expect(render("a `foo(\\`x\\`) bar` b")).toBe("<p>a <code>foo(`x`) bar</code> b</p>");
	});

	test("spans ending in a backslash are not taken for escaped backticks", () => {
		expect(render("path `C:\\` and `\\` here")).toBe("<p>path <code>C:\\</code> and <code>\\</code> here</p>");
		expect(render("Copy `C:\\src\\`, `D:\\dst\\`, then run `make`.")).toBe(
			"<p>Copy <code>C:\\src\\</code>, <code>D:\\dst\\</code>, then run <code>make</code>.</p>",
		);
		expect(render("Use `C:\\`, `D:\\` and `E`.")).toBe("<p>Use <code>C:\\</code>, <code>D:\\</code> and <code>E</code>.</p>");
	});

	test("an escaped span still streaming renders as CommonMark until it closes", () => {
		expect(render("a `x = \\`y")).toBe("<p>a <code>x = \\</code>y</p>");
		expect(render("a `x = \\`y\\``")).toBe("<p>a <code>x = `y`</code></p>");
	});

	test("an escaped backtick outside a span is a literal backtick, not an opener", () => {
		const md = "the terminal already toggles with Ctrl+\\` in `packages/web/src/terminal.ts`, so I'll make that toggle respond to Cmd+J.";
		expect(render(md)).toBe(
			"<p>the terminal already toggles with Ctrl+` in <code>packages/web/src/terminal.ts</code>, so I'll make that toggle respond to Cmd+J.</p>",
		);
		expect(render("press \\` then `x`")).toBe("<p>press ` then <code>x</code></p>");
		// An escaped backslash leaves the backtick unescaped; CommonMark shows one backslash.
		expect(render("a \\\\`b` c")).toBe("<p>a \\<code>b</code> c</p>");
		expect(render("| key | file |\n| --- | --- |\n| Ctrl+\\` | `a|b` |")).toContain("<td>Ctrl+`</td><td><code>a|b</code></td>");
	});

	test("other inline markup still works around code", () => {
		expect(render("**[x.ts](file:///x.ts)** — remove `y`")).toBe("<p><strong><span>x.ts</span></strong> — remove <code>y</code></p>");
	});
});

describe("lists", () => {
	test("fences and sub-lists indented under an item stay inside it", () => {
		const md = "1. **One.** Intro:\n   ```ts\n   const a = 1;\n   ```\n\n2. Two.\n   - Sub `x`.\n   - Sub two:\n     ```ts\n     f();\n     ```\n\n3. Three.\n\nAfter.";
		expect(render(md)).toBe(
			"<ol><li><strong>One.</strong> Intro:<div><pre><span>const a = 1;</span></pre><div><button></button></div></div></li><li>Two.<ul><li>Sub <code>x</code>.</li><li>Sub two:<div><pre><span>f();</span></pre><div><button></button></div></div></li></ul></li><li>Three.</li></ol><p>After.</p>",
		);
	});
	test("an unindented fence after a list closes it", () => {
		expect(render("- a\n```\ncode\n```\n- b")).toBe("<ul><li>a</li></ul><div><pre><span>code</span></pre><div><button></button></div></div><ul><li>b</li></ul>");
	});
});

const renderTree = (md: string) => {
	const root = new Elem("DIV");
	renderRich(root as unknown as HTMLElement, md);
	return root;
};

describe("shell code blocks", () => {
	const runs: [string, boolean][] = [];

	test("shellCommand takes the prompt lines of a console block, else everything", () => {
		expect(shellCommand("$ ls\nfile.txt\n$ pwd\n/tmp\n")).toBe("ls\npwd");
		expect(shellCommand("% echo hi\nhi")).toBe("echo hi");
		expect(shellCommand("echo a\necho b\n\n")).toBe("echo a\necho b");
		expect(shellCommand("cost: $5\n  $ not a prompt")).toBe("cost: $5\n  $ not a prompt");
		expect(shellCommand("\n\n")).toBe("");
	});

	test("shellCommand runs a script whole when a `$ ` line is inside it, not at its start", () => {
		const script = "cat <<'EOF' > README.md\nExample:\n$ rm -rf dist\nEOF";
		expect(shellCommand(script)).toBe(script);
		expect(shellCommand("# list files\n$ ls\nfile.txt")).toBe("ls");
	});

	test("shellCommand keeps a prompt line's continuations", () => {
		expect(shellCommand("$ curl -s \\\n  https://example.com\nok")).toBe("curl -s \\\n  https://example.com");
		expect(shellCommand("$ echo a \\\n> b\na b\n$ pwd")).toBe("echo a \\\nb\npwd");
		expect(shellCommand("$ echo '\\\\'\n\\\n$ pwd")).toBe("echo '\\\\'\npwd");
	});

	test("a closed shell fence gets Paste and Run buttons that call the runner", () => {
		runs.length = 0;
		setCommandRunner((c, submit) => runs.push([c, submit]));
		try {
			const root = renderTree("```bash\n$ ls\nout\n```");
			const wrap = root.children[0] as Elem;
			expect(wrap.tagName).toBe("DIV");
			expect(wrap.out).toBe("<div><pre><span>$ ls\nout</span></pre><div><button></button><button>Paste</button><button>Run</button></div></div>");
			const [, paste, run] = (wrap.children[1] as Elem).children as Elem[];
			expect(paste!.type).toBe("button");
			expect(paste!.title).toBe("Paste into terminal");
			expect(paste!.attrs["aria-label"]).toBe("Paste into terminal");
			expect(run!.type).toBe("button");
			expect(run!.title).toBe("Run in terminal");
			expect(run!.attrs["aria-label"]).toBe("Run in terminal");
			paste!.listeners.click!();
			run!.listeners.click!();
			expect(runs).toEqual([
				["ls", false],
				["ls", true],
			]);
			expect(render("```Zsh title\necho hi\n```")).toContain("<button>Run</button>");
		} finally {
			setCommandRunner(undefined);
		}
	});

	test("a closed fence's Copy button writes its whole body to the clipboard", async () => {
		const written: string[] = [];
		const nav = globalThis.navigator as unknown as { clipboard: unknown };
		const saved = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
		Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (s: string) => void written.push(s) } });
		try {
			const wrap = renderTree("```ts\nconst a = 1;\nf(a);\n```").children[0] as Elem;
			const [copy] = (wrap.children[1] as Elem).children as Elem[];
			expect(copy!.type).toBe("button");
			expect(copy!.attrs["aria-label"]).toBe("Copy code");
			copy!.listeners.click!();
			await Promise.resolve();
			expect(written).toEqual(["const a = 1;\nf(a);"]);
		} finally {
			if (saved) Object.defineProperty(nav, "clipboard", saved);
			else delete nav.clipboard;
		}
	});

	test("unclosed and empty fences stay a bare pre; non-shell and runner-less ones get only Copy", () => {
		setCommandRunner(() => {});
		try {
			expect(render("```bash\necho hi")).toBe("<pre>echo hi</pre>");
			expect(render("```bash\n\n```")).toBe("<pre></pre>");
			expect(render("```ts\nlet x\n```")).toBe("<div><pre><span>let x</span></pre><div><button></button></div></div>");
			const root = new Elem("DIV");
			renderRich(root as unknown as HTMLElement, "> ```bash\n> echo hi\n> ```", { runnable: false });
			expect(root.out).toBe("<div><blockquote><div><pre><span>echo hi</span></pre><div><button></button></div></div></blockquote></div>");
		} finally {
			setCommandRunner(undefined);
		}
		expect(render("```bash\necho hi\n```")).toBe("<div><pre><span>echo hi</span></pre><div><button></button></div></div>");
	});
});

/** A rendered table from its <tbody> on. */
const tableBody = (md: string) => {
	const out = render(md);
	return out.slice(out.indexOf("<tbody>"));
};

describe("markdown-it rendering", () => {
	test("backslash escapes give literal * and _", () => {
		expect(render("a \\*b\\* and \\_c\\_")).toBe("<p>a *b* and _c_</p>");
	});

	test("emphasis nests", () => {
		expect(render("**bold *and italic***")).toBe("<p><strong>bold <em>and italic</em></strong></p>");
		expect(render("*a **b** c*")).toBe("<p><em>a <strong>b</strong> c</em></p>");
		expect(render("~~gone~~")).toBe("<p><del>gone</del></p>");
	});

	test("link targets may hold parentheses", () => {
		const tree = renderTree("[x](https://en.wikipedia.org/wiki/Foo_(bar))");
		const a = (tree.children[0] as Elem).children[0] as Elem;
		expect(a).toBeInstanceOf(Anchor);
		expect((a as unknown as { href: string }).href).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
		expect(a.out).toBe("<a>x</a>");
	});

	test("only http(s) links are anchors; file links are spans; bare URLs autolink", () => {
		expect(render("[x.ts](file:///x.ts)")).toBe("<p><span>x.ts</span></p>");
		expect(render("see https://example.com/a?b=1.")).toBe("<p>see <a>https://example.com/a?b=1</a>.</p>");
		expect(render("[**b** `c`](https://e.com)")).toBe("<p><a><strong>b</strong> <code>c</code></a></p>");
	});

	test("file names are not linkified", () => {
		expect(render("edit README.md and markdown.ts or www.example.com")).toBe("<p>edit README.md and markdown.ts or www.example.com</p>");
	});

	test("images render as links, never <img>", () => {
		expect(render("![a cat](https://e.com/c.png)")).toBe("<p><a>a cat</a></p>");
		expect(render("![local](file:///c.png)")).toBe("<p><span>local</span></p>");
	});

	test("raw HTML is shown as text", () => {
		expect(render("<b>x</b> <script>alert(1)</script>")).toBe("<p><b>x</b> <script>alert(1)</script></p>");
		expect(render("<div>\nhi\n</div>")).toBe("<p><div><br></br>hi<br></br></div></p>");
	});

	test("no setext headings; a rule follows a paragraph", () => {
		expect(render("a\n-")).toBe("<p>a<br></br>-</p>");
		expect(render("text\n---")).toBe("<p>text</p><hr></hr>");
	});

	test("headings render two levels lower, capped at h6", () => {
		expect(render("# a\n## b\n###### c")).toBe("<h3>a</h3><h4>b</h4><h6>c</h6>");
	});

	test("indented text is a paragraph, not code", () => {
		expect(render("    four spaces")).toBe("<p>four spaces</p>");
	});

	test("a bullet character starts a list item, except inside a fence", () => {
		expect(render("Intro:\n• one\n  • two\n• three")).toBe("<p>Intro:</p><ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>");
		expect(render("```\n• keep\n```\n• x")).toBe("<div><pre><span>• keep</span></pre><div><button></button></div></div><ul><li>x</li></ul>");
	});

	test("a code span with a pipe stays in its table cell", () => {
		expect(render("| a | b |\n|---|---|\n| `string | null` | x |")).toBe(
			"<div><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>string | null</code></td><td>x</td></tr></tbody></table></div>",
		);
	});

	test("table alignment", () => {
		const th = ((renderTree("| a | b |\n|:-:|--:|\n| 1 | 2 |").children[0] as Elem).children[0] as Elem).children[0] as Elem;
		const cells = (th.children[0] as Elem).children as Elem[];
		expect(cells.map((c) => c.style.textAlign)).toEqual(["center", "right"]);
	});

	test("hex colour code spans get a swatch", () => {
		const code = ((renderTree("`#fa0`").children[0] as Elem).children[0] as Elem).children as Elem[];
		expect(code).toHaveLength(2);
		expect((code[0] as Elem).style.backgroundColor).toBe("#fa0");
	});

	test("blockquotes and hard breaks", () => {
		expect(render("> a\n> b")).toBe("<blockquote><p>a<br></br>b</p></blockquote>");
	});

	test("an ordered list keeps its start", () => {
		const ol = renderTree("3. a\n4. b").children[0] as unknown as OList & { start: number };
		expect(ol.start).toBe(3);
	});

	test("a closed shell fence inside a list item still gets buttons", () => {
		setCommandRunner(() => {});
		try {
			expect(render("1. Run:\n   ```bash\n   ls\n   ```\n2. Done")).toBe(
				"<ol><li>Run:<div><pre><span>ls</span></pre><div><button></button><button>Paste</button><button>Run</button></div></div></li><li>Done</li></ol>",
			);
			expect(render("1. Run:\n   ```bash\n   ls")).toBe("<ol><li>Run:<pre>ls</pre></li></ol>");
			expect(render("> ```sh\n> ls\n> ```")).toContain("<button>Run</button>");
			expect(render("```sh\nls\n``")).toBe("<pre>ls\n``</pre>");
		} finally {
			setCommandRunner(undefined);
		}
	});

	test("a fence stays unclosed until a real closing fence", () => {
		setCommandRunner(() => {});
		try {
			expect(render("```bash\necho hi\n> ```")).toBe("<pre>echo hi\n> ```</pre>");
			expect(render("```bash\necho hi\n    ```")).toBe("<pre>echo hi\n    ```</pre>");
			expect(render("```bash\r\necho hi\r\n```")).toContain("<button>Run</button>");
		} finally {
			setCommandRunner(undefined);
		}
	});

	test("bullets follow markdown-it's fences, and work in quotes", () => {
		expect(render("```markdown\n> ```\n```\n• after")).toBe("<div><pre><span>> ```</span></pre><div><button></button></div></div><ul><li>after</li></ul>");
		expect(render("> ```\n> code\n\n• after")).toBe("<blockquote><pre>code</pre></blockquote><ul><li>after</li></ul>");
		expect(render("    ```\n• after")).toBe("<p>```</p><ul><li>after</li></ul>");
		expect(render("> • one\n> • two")).toBe("<blockquote><ul><li>one</li><li>two</li></ul></blockquote>");
	});

	test("table code-span pipes: CRLF, unmatched runs, escapes and template literals", () => {
		expect(tableBody("| a | b |\r\n|---|---|\r\n| `x | y` | z |")).toBe("<tbody><tr><td><code>x | y</code></td><td>z</td></tr></tbody></table></div>");
		// An unmatched run is literal as a whole: its second backtick doesn't open a span across the cell separator.
		expect(tableBody("| a | b |\n|---|---|\n| ``x | `y` |")).toBe("<tbody><tr><td>``x</td><td><code>y</code></td></tr></tbody></table></div>");
		expect(tableBody("| a | b |\n|---|---|\n| \\\\`x|y` | ok |")).toBe("<tbody><tr><td>\\<code>x|y</code></td><td>ok</td></tr></tbody></table></div>");
		expect(tableBody("| a | b |\n|---|---|\n| `s = \\`x|y\\`` | ok |")).toBe("<tbody><tr><td><code>s = `x|y`</code></td><td>ok</td></tr></tbody></table></div>");
		expect(tableBody("- list\n\n  | a | b |\n  |---|---|\n  | `x | y` | z |")).toBe(
			"<tbody><tr><td><code>x | y</code></td><td>z</td></tr></tbody></table></div></li></ul>",
		);
	});

	test("fences inside • lists are found after the bullets become list items", () => {
		expect(render("• One:\n    ```bash\n    • keep me\n    ```")).toBe("<ul><li>One:<div><pre><span>• keep me</span></pre><div><button></button></div></div></li></ul>");
		expect(render("• One:\n  • Two:\n    ```md\n    | a | b |\n    |---|---|\n    | `x|y` | z |\n    ```")).toBe(
			"<ul><li>One:<ul><li>Two:<div><pre><span>| a | b |\n|---|---|\n| `x|y` | z |</span></pre><div><button></button></div></div></li></ul></li></ul>",
		);
		expect(render("• ```bash\n  • keep\n  ```")).toBe("<ul><li><div><pre><span>• keep</span></pre><div><button></button></div></div></li></ul>");
	});

	test("only markdown-it's table rows get code-span pipes escaped", () => {
		expect(render("| a | b |\n|---|---|\n| 1 | 2 |\n- type `string | null`")).toContain("<ul><li>type <code>string | null</code></li></ul>");
		expect(render("| a | b |\n|---|---|\n# Heading `a | b`")).toContain("<h3>Heading <code>a | b</code></h3>");
		expect(render("| a | b | c |\n|---|---|\n| `x | y` | z |")).toContain("<code>x | y</code>");
		expect(render("| `a | b` | c |\n|---|---|\n| 1 | 2 |")).toContain("<th><code>a | b</code></th><th>c</th>");
		// A rule (or one still streaming) under a code-span pipe is not a table divider.
		expect(render("returns `string | null`\n---")).toBe("<p>returns <code>string | null</code></p><hr></hr>");
		expect(render("returns `string | null`\n--")).toBe("<p>returns <code>string | null</code><br></br>--</p>");
	});

	test("images inside links don't nest links; an image without alt text shows its URL", () => {
		expect(render("[![badge](https://img.com/a.png)](https://example.com)")).toBe("<p><a>badge</a></p>");
		expect(render("![](https://img.com/a.png)")).toBe("<p><a>https://img.com/a.png</a></p>");
	});

	test("an escaped backtick right before a template-literal span", () => {
		expect(render("a \\``x = \\`y\\`` c")).toBe("<p>a `<code>x = `y`</code> c</p>");
	});

	test("a loose list item keeps its first paragraph bare, later ones as <p>", () => {
		expect(render("- a\n\n  b\n\n- c")).toBe("<ul><li>a<p>b</p></li><li>c</li></ul>");
	});
});

/** A formula in a line of text, as its characters; `dm` in display style, `block` on lines of its own. */
const m = (chars: string) => `<span><math>${chars}</math></span>`;
const dm = (chars: string) => `<span><math block>${chars}</math></span>`;
const block = (chars: string) => `<div><math block>${chars}</math></div>`;

describe("math", () => {
	test("all four delimiters", () => {
		expect(render("a $x+1$ b")).toBe(`<p>a ${m("x+1")} b</p>`);
		expect(render("a \\(x+1\\) b")).toBe(`<p>a ${m("x+1")} b</p>`);
		expect(render("a $$x+1$$ b")).toBe(`<p>a ${dm("x+1")} b</p>`);
		expect(render("a \\[x+1\\] b")).toBe(`<p>a ${dm("x+1")} b</p>`);
		expect(render("$$x+1$$")).toBe(block("x+1"));
		expect(render("\\[x+1\\]")).toBe(block("x+1"));
		expect(render("$$x$$ and $$y$$")).toBe(`<p>${dm("x")} and ${dm("y")}</p>`);
	});

	test("formulas from real replies are typeset", () => {
		for (const [md, count] of [
			["outputs logits $z = [2, 1, 0]$. The true class is the **first** one.", 1],
			["$32\\times32\\times3$", 1],
			["$v \\leftarrow \\beta v + g$ and $w \\leftarrow w - \\alpha v$", 2],
			["$h = \\sigma(W_1 x)$, $\\hat y = \\mathrm{softmax}(W_2 h)$, loss $L = $ NLL", 3],
			["$BP = \\min(1, e^{1 - r/c})$", 1],
			["$c = \\sum_i \\alpha_i h_i$", 1],
		] as const) {
			const out = render(md);
			expect([md, out.split("<math>").length - 1]).toEqual([md, count]);
			expect(out).not.toContain("$");
		}
		expect(render("the **first**, $z = [2, 1, 0]$.")).toBe(`<p>the <strong>first</strong>, ${m("z=[2,1,0]")}.</p>`);
		expect(render("loss $L = $ NLL")).toBe(`<p>loss ${m("L=")} NLL</p>`);
		expect(render("the $n$th")).toBe(`<p>the ${m("n")}th</p>`);
		expect(render("costs $5 and x is $y$")).toBe(`<p>costs $5 and x is ${m("y")}</p>`);
	});

	test("a formula may start with a bar", () => {
		expect(render("so $|x|$ and $|V| = n$")).toBe(`<p>so ${m("|x|")} and ${m("|V|=n")}</p>`);
		expect(render("$||w||_2$")).toContain("<math>");
	});

	test("underscores and asterisks in math don't make emphasis", () => {
		const out = render('> *"… the $\\sqrt{d_k}$ in $\\mathrm{softmax}(QK^T/\\sqrt{d_k})V$ is just there."*');
		expect(out).toBe(`<blockquote><p><em>"… the ${m("dk")} in ${m("softmax(QKT/dk)V")} is just there."</em></p></blockquote>`);
		expect(render("$a*b$ and $c*d$")).toBe(`<p>${m("a∗b")} and ${m("c∗d")}</p>`);
	});

	test("money and shell variables stay text", () => {
		for (const text of ["$5 and $10", "$5-$10", "US$5", "$HOME/$PATH", "${a}${b}", "Cost ($) and price ($)", "set $x = $y first", "echo $$", "a $ b $ c", "$x $", "$a\nb\nc$"]) {
			expect(render(text)).not.toContain("<math");
		}
		expect(render("$5 and $10")).toBe("<p>$5 and $10</p>");
		expect(render("| $5 | $10 |\n|---|---|\n| $1 | $2 |")).toBe(
			"<div><table><thead><tr><th>$5</th><th>$10</th></tr></thead><tbody><tr><td>$1</td><td>$2</td></tr></tbody></table></div>",
		);
	});

	test("code wins over math, and escaped dollars are literal", () => {
		expect(render("`$x$` and `\\(y\\)`")).toBe("<p><code>$x$</code> and <code>\\(y\\)</code></p>");
		expect(render("$a `b$` c")).toBe("<p>$a <code>b$</code> c</p>");
		expect(render("```\n$$\nx\n$$\n```")).toBe("<div><pre><span>$$\nx\n$$</span></pre><div><button></button></div></div>");
		expect(render("\\$x\\$")).toBe("<p>$x$</p>");
		expect(render("$a\\$b$")).toBe(`<p>${m("a$b")}</p>`);
		expect(render("\\$$N$ dollars")).toBe(`<p>$${m("N")} dollars</p>`);
	});

	test("a display block keeps lines that look like markdown, and interrupts a paragraph", () => {
		for (const md of ["$$\na\n- b\n+ c\n\n= d\n$$", "\\[\na\n- b\n+ c\n\n= d\n\\]", "$$a\n- b\n+ c\n\n= d$$"]) {
			expect(render(md)).toBe(block("a−b+c=d"));
		}
		expect(render("so\n$$\nx\n$$\nthen")).toBe(`<p>so</p>${block("x")}<p>then</p>`);
		expect(render("$$x$$ done")).toBe(`<p>${dm("x")} done</p>`);
	});

	test("display blocks in list items and quotes", () => {
		expect(render("- one\n  $$\n  - x\n  $$\n- two")).toBe(`<ul><li>one${block("−x")}</li><li>two</li></ul>`);
		expect(render("> $$\n> = x\n> $$\n\nafter")).toBe(`<blockquote>${block("=x")}</blockquote><p>after</p>`);
		// A closer outside the item doesn't close the item's formula.
		expect(render("- $$\n  x\n\ny\n$$")).not.toContain("<math");
	});

	test("unclosed math (still streaming) is literal", () => {
		expect(render("so $x + ")).toBe("<p>so $x +</p>");
		expect(render("so \\(x")).toBe("<p>so (x</p>");
		expect(render("$$\nx + y")).toBe("<p>$$<br></br>x + y</p>");
	});

	test("invalid or untrusted TeX shows its source, also when rendered again", () => {
		for (const tex of ["$\\foo$", "$x^^$", "$\\href{https://e.com}{x}$", "$\\includegraphics{a.png}$", "$\\def\\a{\\a}\\a$", "$\\ref{a}$"]) {
			expect(render(tex)).toBe(`<p><span>${tex}</span></p>`);
			expect(render(tex)).toBe(`<p><span>${tex}</span></p>`);
		}
		expect(render("$$\n\\foo\n$$")).toBe("<div>$$\n\\foo\n$$</div>");
	});

	test("a cached formula is cloned, not moved", () => {
		const [first, second] = [0, 1].map(() => ((renderTree("$q_1$").children[0] as Elem).children[0] as Elem).children[0] as Elem);
		expect(second).not.toBe(first);
		expect(first!.out).toBe("<math>q1</math>");
	});

	test("a pipe in a formula stays in its table cell", () => {
		expect(tableBody("| a | b |\n|---|---|\n| $P(A|B)$ | \\(|x|\\) |")).toBe(`<tbody><tr><td>${m("P(A|B)")}</td><td>${m("|x|")}</td></tr></tbody></table></div>`);
		expect(render("| $P(A|B)$ | b |\n|---|---|\n| 1 | 2 |")).toContain(`<th>${m("P(A|B)")}</th><th>b</th>`);
		expect(tableBody("| a | b |\n|---|---|\n| $|x|$ | y |")).toBe(`<tbody><tr><td>${m("|x|")}</td><td>y</td></tr></tbody></table></div>`);
		expect(tableBody("|a|b|\n|---|---|\n|$|$|")).toBe("<tbody><tr><td>$</td><td>$</td></tr></tbody></table></div>");
		// An escaped pipe is left as it is: GFM's plain pipe.
		expect(tableBody("| a |\n|---|\n| $A\\|B$ |")).toBe(`<tbody><tr><td>${m("A|B")}</td></tr></tbody></table></div>`);
	});

	test("bullet characters in a display block are not list items", () => {
		expect(render("$$\n• x\n$$\n• y")).toBe(`${block("•x")}<ul><li>y</li></ul>`);
	});
});
