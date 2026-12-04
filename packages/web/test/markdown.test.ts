import { describe, expect, test } from "bun:test";

// A minimal DOM, enough for markdown.ts, serialised to compact HTML-like text for assertions.
class Text {
	constructor(public data: string) {}
	get out(): string {
		return this.data;
	}
}
class Elem {
	children: (Elem | Text)[] = [];
	className = "";
	style: Record<string, string> = {};
	attrs: Record<string, string> = {};
	constructor(public tagName: string) {}
	set textContent(v: string) {
		this.children = [new Text(v)];
	}
	append(...n: (Elem | Text)[]) {
		this.children.push(...n);
	}
	appendChild<T extends Elem | Text>(n: T): T {
		this.children.push(n);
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
	get classList() {
		return { add: (c: string) => (this.className = `${this.className} ${c}`.trim()) };
	}
	get out(): string {
		const tag = this.tagName.toLowerCase();
		return `<${tag}>${this.children.map((c) => c.out).join("")}</${tag}>`;
	}
}
class OList extends Elem {}
class UList extends Elem {}
class Anchor extends Elem {}
const g = globalThis as Record<string, unknown>;
g.HTMLOListElement ??= OList;
g.HTMLUListElement ??= UList;
g.HTMLAnchorElement ??= Anchor;
g.document = Object.assign((g.document as object | undefined) ?? { title: "Ouroboros" }, {
	createElement: (tag: string) => (tag === "ol" ? new OList("OL") : tag === "ul" ? new UList("UL") : tag === "a" ? new Anchor("A") : new Elem(tag.toUpperCase())),
	createTextNode: (s: string) => new Text(s),
});
const { renderRich } = await import("../src/markdown.ts");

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
			'<p>Have <code>storageKey</code> strip a leading <code>"ouroboros."</code> for non-default apps (<code>APP_ID === "ouroboros" ? key : </code>${APP_ID}.${key.replace(/^ouroboros\\./, "")}``), drop the <code>APP_ID</code> and <code>DEFAULT_APP</code> exports from <code>store.ts</code>.</p>',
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

	test("other inline markup still works around code", () => {
		expect(render("**[x.ts](file:///x.ts)** — remove `y`")).toBe("<p><strong><span>x.ts</span></strong> — remove <code>y</code></p>");
	});
});

describe("lists", () => {
	test("fences and sub-lists indented under an item stay inside it", () => {
		const md = "1. **One.** Intro:\n   ```ts\n   const a = 1;\n   ```\n\n2. Two.\n   - Sub `x`.\n   - Sub two:\n     ```ts\n     f();\n     ```\n\n3. Three.\n\nAfter.";
		expect(render(md)).toBe(
			"<ol><li><strong>One.</strong> Intro:<pre>const a = 1;</pre></li><li>Two.<ul><li>Sub <code>x</code>.</li><li>Sub two:<pre>f();</pre></li></ul></li><li>Three.</li></ol><p>After.</p>",
		);
	});
	test("an unindented fence after a list closes it", () => {
		expect(render("- a\n```\ncode\n```\n- b")).toBe("<ul><li>a</li></ul><pre>code</pre><ul><li>b</li></ul>");
	});
});
