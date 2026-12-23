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
	get parentNode() {
		return this.parent;
	}
	nodeType = 3;
	nodeName = "#text";
	cloneNode() {
		return new TextNode(this.data);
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
	nodeType = 1;
	get nodeName() {
		return this.tagName;
	}
	get parentElement() {
		return this.parent;
	}
	get parentNode() {
		return this.parent;
	}
	/** Deep, as math.ts asks for. */
	cloneNode(): Elem {
		const e = new Elem(this.tagName);
		e.append(...this.children.map((c) => c.cloneNode()));
		return e;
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
		// A fragment hands over its children.
		this.append(...(n instanceof Fragment ? [...n.children] : [n]));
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
		if (this.tagName.toLowerCase() === sel) return this;
		return this.parent?.closest(sel) ?? null;
	}
	get out(): string {
		const tag = this.tagName.toLowerCase();
		if (tag === "svg" || tag === "path") return "";
		const o = this.style.opacity ? ` o=${this.style.opacity}` : "";
		return `<${tag}${o}>${this.children.map((c) => c.out).join("")}</${tag}>`;
	}
}
class Fragment extends Elem {}

const g = globalThis as Record<string, any>;
const media = { matches: false };
let rafQueue: ((t: number) => void)[] = [];
g.matchMedia ??= () => media;
g.requestAnimationFrame = (cb: (t: number) => void) => rafQueue.push(cb);
g.cancelAnimationFrame = () => {};
g.NodeFilter ??= { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };

/** Listeners stream.ts added to the document (its visibilitychange handler). */
const docListeners: Record<string, (() => void)[]> = {};
/** Install the fake document methods now, so other test files' fakes (set at their load) don't win. */
function installDocument() {
	g.document = Object.assign(g.document ?? { title: "Ouroboros" }, {
		hidden: false,
		addEventListener: (type: string, fn: () => void) => (docListeners[type] ??= []).push(fn),
		createElement: (tag: string) => new Elem(tag.toUpperCase()),
		createElementNS: (_ns: string, tag: string) => new Elem(tag),
		createTextNode: (s: string) => new TextNode(s),
		createDocumentFragment: () => new Fragment("#fragment"),
		createTreeWalker(root: Elem, _show: number, filter: (n: TextNode) => number) {
			const list: (Elem | TextNode)[] = [];
			const walk = (e: Elem) => {
				for (const c of e.children) {
					const verdict = filter(c as TextNode);
					if (verdict === NodeFilter.FILTER_ACCEPT) list.push(c);
					if (verdict !== NodeFilter.FILTER_REJECT && c instanceof Elem) walk(c);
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
/** Step frames of `step` ms until the queue empties; returns the time `textContent` first equals `full` (-1 if never). */
function revealTime(b: Elem, full: string, step: number) {
	let at = -1;
	for (let i = 0; i < 100000 && rafQueue.length; i++) {
		frame(now + step);
		if (at < 0 && b.textContent === full) at = now;
	}
	return at;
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
		stream(b, "abc def ghi jkl mno pqr stu vwx yz abc def ghi jkl mno pqr stu vwx yz abc def ghi jkl mno pqr stu vwx yz", false, true);
		frame(16);
		const first = Number(spans(b)[0]!.style.opacity);
		frames(28); // 448ms later, about half of FADE_MS; the "abc" run is still the oldest one kept
		const mid = Number(spans(b)[0]!.style.opacity);
		expect(spans(b)[0]!.textContent).toBe("abc");
		expect(mid > first && mid < 1).toBe(true);
	});

	test("the whole text is shown once the reveal and fades are over, and the stream keeps it", () => {
		const b = div();
		const text = "lorem ipsum dolor sit amet ".repeat(8).trim();
		stream(b, text, false, true);
		flush();
		expect(b.textContent).toBe(text);
		expect(streamedText(b as unknown as HTMLElement)).toBe(text);
	});

	for (const step of [16, 8]) {
		test(`a short reply is typed at about MIN_RATE (90 chars/s) with ${step}ms frames`, () => {
			const b = div();
			const text = "the quick brown fox jumps over the lazy dog ok"; // 46 chars
			stream(b, text, false, true);
			const at = revealTime(b, text, step);
			const expected = (text.length / 90) * 1000;
			expect(at).toBeGreaterThan(expected * 0.8);
			expect(at).toBeLessThan(expected * 1.2);
		});
	}

	test("a long burst is limited by CATCH_UP_MS, slower than a word a frame, and frame-rate independent", () => {
		const text = "lorem ipsum dolor sit amet ".repeat(75).trim(); // ~2000 chars
		const times = [16, 8].map((step) => {
			rafQueue = [];
			now = 0;
			const b = div();
			stream(b, text, false, true);
			return revealTime(b, text, step);
		});
		const [t16, t8] = times as [number, number];
		// A word per 16ms frame (~6 chars) would take ~5s; the proportional catch-up is slower, but bounded.
		expect(t16).toBeGreaterThan(5500);
		expect(t16).toBeLessThan(9000);
		expect(Math.abs(t16 - t8)).toBeLessThan(t16 * 0.1);
	});
});

describe("plain mode trimming", () => {
	test("leading and trailing whitespace is never shown, however far the reveal is", () => {
		const b = div();
		stream(b, "\n\n  hi there  \n\n", false, true);
		for (let i = 0; i < 80 && rafQueue.length; i++) {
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
		// Frame 1 shows "ab" (word extended). The spaces after it come a few frames later (the word borrowed
		// its credit) and is trimmed away, so the whole fade must stay on "ab" and nothing may be wrapped
		// beyond the text that exists.
		stream(b, "ab   cd", false, true);
		frame(16);
		expect(b.out).toBe("<div><span o=0.100>ab</span></div>");
		frame(32);
		expect(b.textContent).toBe("ab"); // still in debt: nothing new yet
		frame(48);
		expect(b.textContent).toBe("ab");
		expect(spans(b).map((s) => s.textContent)).toEqual(["ab"]);
		// The first run is older, so it is a little more opaque than at birth.
		expect(Number(spans(b)[0]!.style.opacity)).toBeGreaterThan(0.1);
	});

	test("crossing a whitespace gap, the faded tail is always shown text and never empty", () => {
		const b = div();
		// 60 x's then 6 spaces then "tail": each frame reveals about 5 characters, so the whitespace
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
		frame(32); // nothing: the word borrowed ahead
		frame(48); // one space
		frame(64); // another space
		expect(b.textContent).toBe("abc");
		expect(spans(b).map((s) => s.textContent)).toEqual(["abc"]);
		// Both whitespace runs were deducted, leaving only the "abc" run (opacity by its age, 48ms).
		expect(Number(spans(b)[0]!.style.opacity)).toBeCloseTo(0.1 + 0.9 * (1 - (1 - 48 / 900) ** 2), 2);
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

/** Hide or show the tab, firing visibilitychange. */
function setHidden(hidden: boolean) {
	g.document.hidden = hidden;
	for (const fn of docListeners.visibilitychange ?? []) fn();
}

describe("hidden tab", () => {
	test("text arriving while the tab is hidden is shown at once on return, not typed out", () => {
		const b = div();
		setHidden(true);
		stream(b, "arrived while away", false, true);
		setHidden(false);
		frame(16);
		expect(b.out).toBe("<div>arrived while away</div>");
		expect(rafQueue.length).toBe(0);
	});

	test("hiding the tab finishes a reveal in progress, fades and all", () => {
		const b = div();
		stream(b, "a reply that was still being typed out when the tab was left", false, true);
		frame(32);
		expect(b.textContent.length).toBeLessThan(20);
		setHidden(true);
		setHidden(false);
		frame(48);
		expect(b.out).toBe("<div>a reply that was still being typed out when the tab was left</div>");
		expect(rafQueue.length).toBe(0);

		// Back in view, new text reveals as usual again.
		stream(b, " and more", false, true);
		frame(64);
		expect(spans(b).length).toBe(1);
	});
});

describe("settling a block mid-reveal", () => {
	for (const [name, set] of [
		["instant", () => {}],
		["reduced motion", () => (mq.matches = true)],
		["a hidden tab (no visibilitychange seen)", () => (g.document.hidden = true)],
	] as const) {
		test(`more text with ${name} drops the earlier fades instead of fading the new tail`, () => {
			const b = div();
			stream(b, "the start of a reply that is being typed", false, true);
			frame(32);
			expect(spans(b).length).toBe(1);
			set();
			stream(b, " and the rest", name === "instant", true);
			frame(48);
			expect(b.out).toBe("<div>the start of a reply that is being typed and the rest</div>");
			expect(rafQueue.length).toBe(0);
		});
	}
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

const findMath = (b: Elem): Elem | undefined => b.children.flatMap((c) => (c instanceof Elem ? [c.tagName === "math" ? c : findMath(c)] : [])).find(Boolean);

describe("fading formulas", () => {
	const all = (e: Elem): Elem[] => e.children.flatMap((c) => (c instanceof Elem ? [c, ...all(c)] : []));

	test("a formula fades as a whole, with no span inside <math>", () => {
		const b = div();
		stream(b, "so $a+b+c+d+e+f+g+h$");
		let faded = 0;
		for (let i = 0; i < 100 && rafQueue.length; i++) {
			frame(now + 16);
			const formula = findMath(b);
			if (!formula) continue;
			expect(all(formula).some((e) => e.tagName === "SPAN")).toBe(false);
			if (Number(formula.parent!.style.opacity) < 1) faded++;
		}
		expect(faded).toBeGreaterThan(1);
		flush();
		expect(findMath(b)!.parent!.style.opacity).toBeUndefined();
	});

	test("its source length counts against the older runs", () => {
		const b = div();
		stream(b, "word word ", true);
		frame(16);
		stream(b, "$x_1 + x_2$");
		for (let i = 0; i < 100 && !findMath(b); i++) frame(now + 16);
		// The runs that revealed the source go to the formula; the settled words before it stay unwrapped.
		expect(all(b).filter((e) => e.style.opacity)).toEqual([findMath(b)!.parent!]);
	});
});
