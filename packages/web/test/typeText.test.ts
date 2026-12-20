import { afterAll, beforeEach, expect, test } from "bun:test";

// The typer reads document.hidden and matchMedia on each set, and listens for visibilitychange at load; its timers run
// from a queue stepped by hand here. The originals go back afterwards.
const g = globalThis as Record<string, unknown>;
const keys = ["document", "matchMedia", "setTimeout", "clearTimeout"] as const;
const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
let listener: (() => void) | undefined;
const doc = { hidden: false, addEventListener: (_: string, f: () => void) => (listener = f) };
let reduced = false;
let queue: { id: number; f: () => void; ms: number }[] = [];
let nextId = 1;
function installGlobals() {
	g.document = doc;
	g.matchMedia = () => ({ matches: reduced });
	g.setTimeout = (f: () => void, ms: number) => {
		const id = nextId++;
		queue.push({ id, f, ms });
		return id;
	};
	g.clearTimeout = (id?: number) => {
		queue = queue.filter((t) => t.id !== id);
	};
}
installGlobals();
const { createTyper, finishTyping } = await import("../src/typeText.ts");

afterAll(() => {
	finishTyping();
	for (const [k, d] of saved) {
		if (d) Object.defineProperty(g, k, d);
		else delete g[k];
	}
});

beforeEach(() => {
	installGlobals();
	finishTyping();
	queue = [];
	doc.hidden = false;
	reduced = false;
});

/** Runs the next queued timer; returns its delay. */
function tick(): number | undefined {
	const t = queue.shift();
	t?.f();
	return t?.ms;
}
/** Runs timers until none is left, returning each step's text. */
function run(el: { textContent: string | null }): string[] {
	const seen: string[] = [];
	while (queue.length) {
		tick();
		seen.push(el.textContent ?? "");
	}
	return seen;
}
const node = (text = "") => ({ textContent: text }) as unknown as HTMLElement;

test("shows the first text at once", () => {
	const el = node();
	createTyper("Alpha", el);
	expect(el.textContent).toBe("Alpha");
	expect(queue).toHaveLength(0);
});

test("erases the differing tail, then types the rest", () => {
	const el = node();
	const t = createTyper("Abc", el);
	t.set("Axy", true);
	expect(el.textContent).toBe("Ab");
	expect(queue[0]!.ms).toBe(22);
	expect(run(el)).toEqual(["A", "Ax", "Axy", "Axy"]);
	expect(queue).toHaveLength(0);
});

test("types at its own pace across re-renders toward the same text", () => {
	const t = createTyper("A");
	const first = node();
	t.attach(first);
	t.set("Abcd", true);
	expect(first.textContent).toBe("Ab");
	expect(queue).toHaveLength(1);
	// A re-render sets the same name in a new element: nothing advances until the timer fires.
	const second = node();
	t.attach(second);
	t.set("Abcd", true);
	expect(second.textContent).toBe("Ab");
	expect(queue).toHaveLength(1);
	tick();
	expect(second.textContent).toBe("Abc");
	expect(first.textContent).toBe("Ab");
});

test("a new text mid-way turns from what is shown", () => {
	const el = node();
	const t = createTyper("", el);
	t.set("Hello", true);
	tick();
	expect(el.textContent).toBe("He");
	t.set("Hi", true);
	expect(el.textContent).toBe("H");
	expect(run(el).at(-1)).toBe("Hi");
});

test("shows the text at once without animate, in a hidden tab, or with reduced motion", () => {
	const el = node();
	const t = createTyper("One", el);
	t.set("Two", false);
	expect(el.textContent).toBe("Two");
	doc.hidden = true;
	t.set("Three", true);
	expect(el.textContent).toBe("Three");
	doc.hidden = false;
	reduced = true;
	t.set("Four", true);
	expect(el.textContent).toBe("Four");
	expect(queue).toHaveLength(0);
});

test("setting the target again without animation finishes the typing", () => {
	const el = node();
	const t = createTyper("Alpha", el);
	t.set("Beta", true);
	t.set("Beta", false);
	expect(el.textContent).toBe("Beta");
	expect(queue).toHaveLength(0);
	t.set("Gamma", true);
	reduced = true;
	t.set("Gamma", true);
	expect(el.textContent).toBe("Gamma");
	expect(queue).toHaveLength(0);
});

test("leaving the tab finishes every typing", () => {
	const a = node();
	const b = node();
	createTyper("Aa", a).set("Alpha", true);
	createTyper("Bb", b).set("Beta", true);
	doc.hidden = true;
	listener?.();
	expect(a.textContent).toBe("Alpha");
	expect(b.textContent).toBe("Beta");
	expect(queue).toHaveLength(0);
});

test("finish stops the typing and shows the target", () => {
	const el = node();
	const t = createTyper("x", el);
	t.set("xyz", true);
	t.finish();
	expect(el.textContent).toBe("xyz");
	expect(queue).toHaveLength(0);
});
