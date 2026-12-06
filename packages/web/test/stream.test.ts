import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { NO_SUGGESTIONS } from "@get-ouroboros/ouroboros-protocol";

// A minimal DOM for stream.ts: text nodes that can be split and replaced, elements with a style, a text
// tree walker, and a manually driven requestAnimationFrame.
class TextNode {
	parent: Elem | null = null;
	constructor(public data: string) {}
	get parentElement() {
		return this.parent;
	}
	splitText(at: number) {
		const tail = new TextNode(this.data.slice(at));
		this.data = this.data.slice(0, at);
		const sibs = this.parent!.children;
		sibs.splice(sibs.indexOf(this) + 1, 0, tail);
		tail.parent = this.parent;
		return tail;
	}
	replaceWith(n: Elem | TextNode) {
		const p = this.parent!;
		p.children[p.children.indexOf(this)] = n;
		n.parent = p;
		this.parent = null;
	}
	get textContent() {
		return this.data;
	}
	/** Serialised form: spans show their opacity. */
	get out(): string {
		return this.data;
	}
}
class Elem {
	children: (Elem | TextNode)[] = [];
	parent: Elem | null = null;
	className = "";
	style: Record<string, string> = {};
	attrs: Record<string, string> = {};
	type = "";
	title = "";
	constructor(public tagName: string) {}
	get parentElement() {
		return this.parent;
	}
	get textContent(): string {
		return this.children.map((c) => c.textContent).join("");
	}
	set textContent(v: string) {
		this.replaceChildren(...(v ? [new TextNode(v)] : []));
	}
	replaceChildren(...n: (Elem | TextNode | string)[]) {
		for (const c of this.children) c.parent = null;
		this.children = [];
		this.append(...n);
	}
	append(...n: (Elem | TextNode | string)[]) {
		for (const x of n) {
			const node = typeof x === "string" ? new TextNode(x) : x;
			if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
			node.parent = this;
			this.children.push(node);
		}
	}
	appendChild<T extends Elem | TextNode>(n: T): T {
		this.append(n);
		return n;
	}
	prepend(n: Elem | TextNode) {
		n.parent = this;
		this.children.unshift(n);
	}
	replaceWith(n: Elem | TextNode) {
		TextNode.prototype.replaceWith.call(this, n);
	}
	setAttribute(k: string, v: string) {
		this.attrs[k] = v;
	}
	addEventListener() {}
	get classList() {
		return { add: (c: string) => (this.className = `${this.className} ${c}`.trim()) };
	}
	closest(sel: string): Elem | null {
		for (let e: Elem | null = this; e; e = e.parent) if (e.tagName.toLowerCase() === sel) return e;
		return null;
	}
	get out(): string {
		const tag = this.tagName.toLowerCase();
		if (tag === "svg" || tag === "path") return "";
		const o = this.style.opacity ? ` o=${this.style.opacity}` : "";
		return `<${tag}${o}>${this.children.map((c) => c.out).join("")}</${tag}>`;
	}
}

const g = globalThis as Record<string, any>;
const media = { matches: false };
let rafQueue: ((t: number) => void)[] = [];
g.matchMedia ??= () => media;
g.requestAnimationFrame = (cb: (t: number) => void) => rafQueue.push(cb);
g.cancelAnimationFrame = () => {};
g.NodeFilter ??= { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };

/** Install the fake document methods now, so other test files' fakes (set at their load) don't win. */
function installDocument() {
	g.document = Object.assign(g.document ?? { title: "Ouroboros" }, {
		createElement: (tag: string) => new Elem(tag.toUpperCase()),
		createElementNS: (_ns: string, tag: string) => new Elem(tag),
		createTextNode: (s: string) => new TextNode(s),
		createTreeWalker(root: Elem, _show: number, filter: (n: TextNode) => number) {
			const list: TextNode[] = [];
			const walk = (e: Elem) => {
				for (const c of e.children) {
					if (c instanceof TextNode) {
						if (filter(c) === NodeFilter.FILTER_ACCEPT) list.push(c);
					} else walk(c);
				}
			};
			walk(root);
			let i = -1;
			return {
				get currentNode() {
					return list[i]!;
				},
				nextNode: () => ++i < list.length,
			};
		},
	});
}
installDocument();
const mq = g.matchMedia("(prefers-reduced-motion: reduce)");
const { streamText, streamedText } = await import("../src/stream.ts");
type Intercept = import("../src/stream.ts").Intercept;

const div = () => new Elem("DIV");
const stream = (b: Elem, text: string, instant = false, plain = false, intercept?: Intercept) => streamText(b as unknown as HTMLElement, text, instant, plain, intercept);

let now = 0;
let nowSpy: ReturnType<typeof spyOn>;
/** Run the one queued animation frame at timestamp t (performance.now is kept in step). */
function frame(t: number) {
	now = t;
	const cbs = rafQueue;
	rafQueue = [];
	for (const cb of cbs) cb(t);
}
/** Frames every 16ms from the current time, `n` of them. */
function frames(n: number) {
	for (let i = 0; i < n; i++) frame(now + 16);
}
/** Run 64ms frames until the reveal and fades are over; returns how many it took. */
function flush() {
	let n = 0;
	while (rafQueue.length && n < 5000) {
		frame(now + 64);
		n++;
	}
	return n;
}
const spans = (b: Elem) => b.children.filter((c): c is Elem => c instanceof Elem && c.tagName === "SPAN");

beforeEach(() => {
	installDocument();
	media.matches = false;
	mq.matches = false;
	now = 0;
	rafQueue = [];
	nowSpy = spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => {
	flush();
	nowSpy.mockRestore();
});

describe("plain mode reveal", () => {
	test("reveals a prefix with the newest run faded, then settles to bare text", () => {
		const b = div();
		stream(b, "hello world foo bar", false, true);
		frame(16); // dt 16ms: one character, extended to the word boundary
		expect(b.textContent).toBe("hello");
		const [s] = spans(b);
		expect(s!.textContent).toBe("hello");
		expect(Number(s!.style.opacity)).toBeLessThan(1); // revealed at t=16, age 0 -> 0.1
		frames(2);
		expect("hello world foo bar".startsWith(b.textContent)).toBe(true);
		expect(b.textContent.length).toBeLessThan("hello world foo bar".length);

		flush();
		expect(b.out).toBe("<div>hello world foo bar</div>"); // no fade spans left
		expect(rafQueue.length).toBe(0); // block left the active set, no further frame requested
	});

	test("fade opacity rises with age and stays below 1 while fresh", () => {
		const b = div();
		stream(b, "abc def", false, true);
		frame(16);
		const first = Number(spans(b)[0]!.style.opacity);
		frame(16 + 280); // half of FADE_MS old; "abc" still the oldest run kept
		const mid = spans(b).map((s) => Number(s.style.opacity));
		expect(mid.every((o) => o > first && o < 1)).toBe(true);
	});

	test("the reveal finishes in about CATCH_UP_MS and later frames add nothing", () => {
		const b = div();
		const text = "lorem ipsum dolor sit amet ".repeat(8).trim();
		stream(b, text, false, true);
		flush();
		expect(b.textContent).toBe(text);
		expect(streamedText(b as unknown as HTMLElement)).toBe(text);
	});
});

describe("plain mode trimming", () => {
	test("leading and trailing whitespace is never shown, however far the reveal is", () => {
		const b = div();
		stream(b, "\n\n  hi there  \n\n", false, true);
		for (let i = 0; i < 40 && rafQueue.length; i++) {
			frame(now + 16);
			expect(b.textContent).toBe(b.textContent.trim());
			expect("hi there".startsWith(b.textContent)).toBe(true);
		}
		expect(b.out).toBe("<div>hi there</div>");
	});

	test("only whitespace revealed so far shows nothing", () => {
		const b = div();
		stream(b, " \n \n\nword", false, true);
		frame(16); // one character: whitespace only
		expect(b.children.length).toBe(0);
		flush();
		expect(b.out).toBe("<div>word</div>");
	});

	test("trailing whitespace is taken off the newest run first", () => {
		const b = div();
		// Frame 1 shows "ab" (word extended). Frame 2 adds the single space after it, which is trimmed away,
		// so the whole fade must stay on "ab" and nothing may be wrapped beyond the text that exists.
		stream(b, "ab cd", false, true);
		frame(16);
		expect(b.out).toBe("<div><span o=0.100>ab</span></div>");
		frame(32);
		expect(b.textContent).toBe("ab");
		expect(spans(b).map((s) => s.textContent)).toEqual(["ab"]);
		// The first run is older, so it is a little more opaque than at birth.
		expect(Number(spans(b)[0]!.style.opacity)).toBeGreaterThan(0.1);
	});

	test("crossing a whitespace gap, the faded tail is always shown text and never empty", () => {
		const b = div();
		// 60 x's then 6 spaces then "tail": early frames reveal 2-3 characters each, so the whitespace
		// gap is crossed by several runs and every frame has some trailing whitespace to take off.
		const text = `${"x".repeat(60)}${" ".repeat(6)}tail`;
		stream(b, text, false, true);
		let sawGap = false;
		for (let i = 0; i < 200 && rafQueue.length; i++) {
			frame(now + 64);
			const shown = b.textContent;
			expect(text.startsWith(shown)).toBe(true);
			expect(shown).toBe(shown.trim());
			const faded = spans(b)
				.map((s) => s.textContent)
				.join("");
			// The faded characters are the tail of what is shown, and are never whitespace-only padding.
			expect(shown.endsWith(faded)).toBe(true);
			expect(b.children.every((c) => !(c instanceof Elem) || c.textContent.length > 0)).toBe(true);
			if (shown === "x".repeat(60) && spans(b).length) sawGap = true;
		}
		expect(sawGap).toBe(true);
		expect(b.out).toBe(`<div>${text}</div>`);
	});

	test("a run that is entirely trailing whitespace is skipped, fading the run before it", () => {
		const b = div();
		stream(b, "abc   def", false, true);
		frame(16); // "abc"
		frame(32); // one space
		frame(48); // another space
		expect(b.textContent).toBe("abc");
		expect(spans(b).map((s) => s.textContent)).toEqual(["abc"]);
		// Both whitespace runs were deducted, leaving only the "abc" run (opacity by its age, 32ms).
		expect(Number(spans(b)[0]!.style.opacity)).toBeCloseTo(0.1 + 0.9 * (1 - (1 - 32 / 560) ** 2), 2);
	});
});

describe("plain mode renders literally", () => {
	test("markdown syntax stays as raw characters", () => {
		const b = div();
		stream(b, "**bold** `x`", true, true);
		frame(16);
		expect(b.out).toBe("<div>**bold** `x`</div>");
	});

	test("a bare NO_SUGGESTIONS is shown as text, not replaced by the check note", () => {
		const b = div();
		stream(b, NO_SUGGESTIONS, true, true);
		frame(16);
		expect(b.out).toBe(`<div>${NO_SUGGESTIONS}</div>`);
		const partial = div();
		stream(partial, NO_SUGGESTIONS.slice(0, 4), true, true); // a prefix is not held back either
		frame(32);
		expect(partial.textContent).toBe(NO_SUGGESTIONS.slice(0, 4));
	});
});

describe("instant and reduced motion", () => {
	test("instant shows the whole trimmed text on the first frame with no fade", () => {
		const b = div();
		stream(b, "\n  all of it, at once \n", true, true);
		frame(16);
		expect(b.out).toBe("<div>all of it, at once</div>");
		expect(rafQueue.length).toBe(0);
	});

	test("prefers-reduced-motion is checked on each call and shows everything unanimated", () => {
		const b = div();
		mq.matches = true;
		stream(b, "no motion please ", false, true);
		frame(16);
		expect(b.out).toBe("<div>no motion please</div>");
		expect(rafQueue.length).toBe(0);

		mq.matches = false; // flipped back: the next block animates again
		const c = div();
		stream(c, "motion again please", false, true);
		frame(32);
		expect(c.textContent).toBe("motion");
		expect(spans(c).length).toBe(1);
	});
});

describe("markdown mode", () => {
	test("still renders markdown (not plain)", () => {
		const b = div();
		stream(b, "**b**", true);
		frame(16);
		expect(b.out).toContain("<strong>b</strong>");
	});

	test("without an intercept, short replies and NO_SUGGESTIONS render as text", () => {
		const short = div();
		stream(short, "NO.", true);
		const marker = div();
		stream(marker, NO_SUGGESTIONS, true);
		frame(16);
		expect(short.textContent).toContain("NO.");
		expect(marker.textContent).toContain(NO_SUGGESTIONS);
	});

	test("an intercept can hold the text back, then replace it with an element that ends the reveal", () => {
		const note = new Elem("ASIDE");
		note.textContent = "note";
		const seen: string[] = [];
		const intercept: Intercept = (text) => {
			seen.push(text);
			if (text === "ab") return note as unknown as HTMLElement;
			return text === "a" ? "hold" : undefined;
		};
		const b = div();
		stream(b, "a", false, false, intercept);
		frame(16);
		expect(b.children.length).toBe(0);
		stream(b, "b");
		frame(32);
		expect(b.out).toBe("<div><aside>note</aside></div>");
		expect(streamedText(b as unknown as HTMLElement)).toBe("ab");
		expect(flush()).toBe(0); // the replacement finished the reveal: no frames left
		expect(seen.at(-1)).toBe("ab");
	});

	test("an intercept is ignored in plain mode", () => {
		const b = div();
		stream(b, "a", true, true, () => "hold");
		frame(16);
		expect(b.textContent).toBe("a");
	});
});
