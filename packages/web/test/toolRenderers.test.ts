import { afterEach, describe, expect, test } from "bun:test";
import { type CustomCall, clearCustomCalls, pruneCustomCalls, renderCustomCall, setToolRenderer, stopCustomCalls, type ToolCallInfo } from "../src/toolRenderers.ts";

// A turn box as a list; fake elements know how to leave and replace themselves in it.
class Node {
	nodeType = 1;
	connected = false;
	constructor(public label: string, private box: Node[]) {}
	get isConnected() {
		return this.connected;
	}
	remove() {
		this.box.splice(this.box.indexOf(this), 1);
		this.connected = false;
	}
	replaceWith(n: Node) {
		this.box.splice(this.box.indexOf(this), 1, n);
		this.connected = false;
		n.connected = true;
	}
}

function setup() {
	const box: Node[] = [];
	const calls: Map<string, CustomCall> = new Map();
	const place = (n: unknown) => {
		(n as Node).connected = true;
		box.push(n as Node);
	};
	const feed = (e: { id: string; status: "started" | "completed" | "failed"; name?: string; parentId?: string; input?: unknown; output?: string }, replay = false) =>
		renderCustomCall(calls, "main" as never, 1, { name: "form", ...e }, replay, place as never);
	const stop = (replay = false) => stopCustomCalls(calls, replay);
	return { box, calls, feed, stop };
}

afterEach(() => setToolRenderer("form", undefined));

describe("setToolRenderer", () => {
	test("places the element, calls again on finish with the output, and replaces in place", () => {
		const { box, feed } = setup();
		const seen: ToolCallInfo[] = [];
		setToolRenderer("form", (c) => {
			seen.push(c);
			return new Node(c.status === "started" ? "open" : "done", box) as never;
		});
		box.push(new Node("before", box));
		expect(feed({ id: "a", status: "started", input: { q: 1 } })).toBe(true);
		box.push(new Node("after", box));
		feed({ id: "a", status: "completed", output: "yes" });
		expect(box.map((n) => n.label)).toEqual(["before", "done", "after"]);
		expect(seen.map((c) => [c.status, c.input, c.output])).toEqual([["started", { q: 1 }, undefined], ["completed", { q: 1 }, "yes"]]);
	});

	test("the same element is kept; nothing returned removes it", () => {
		const { box, feed } = setup();
		const node = new Node("card", box);
		let out: Node | undefined = node;
		setToolRenderer("form", () => out as never);
		feed({ id: "a", status: "started" });
		feed({ id: "a", status: "failed" });
		expect(box).toEqual([node]);
		out = undefined;
		feed({ id: "a", status: "completed" });
		expect(box).toEqual([]);
	});

	test("returning nothing at first leaves no row, but the call is still the renderer's", () => {
		const { box, feed } = setup();
		setToolRenderer("form", () => undefined);
		expect(feed({ id: "a", status: "started" })).toBe(true);
		expect(box).toEqual([]);
	});

	test("returning false is nothing, not a failure", () => {
		const { box, calls, feed } = setup();
		setToolRenderer("form", () => false);
		expect(feed({ id: "a", status: "started" })).toBe(true);
		expect(box).toEqual([]);
		expect(calls.has("a")).toBe(true);
	});

	test("pruneCustomCalls drops the calls of turns no longer kept", () => {
		const { calls, feed } = setup();
		setToolRenderer("form", () => undefined);
		feed({ id: "a", status: "started" });
		pruneCustomCalls(calls, (turn) => turn !== 1);
		expect(calls.size).toBe(0);
		feed({ id: "b", status: "started" });
		pruneCustomCalls(calls, (turn) => turn === 1);
		expect([...calls.keys()]).toEqual(["b"]);
	});

	test("replay flag, no renderer, and subagent calls", () => {
		const { feed } = setup();
		const replays: boolean[] = [];
		expect(feed({ id: "x", status: "started" })).toBe(false);
		setToolRenderer("form", (c) => void replays.push(c.replay));
		feed({ id: "a", status: "started" }, true);
		feed({ id: "a", status: "completed" }, false);
		expect(replays).toEqual([true, false]);
		expect(feed({ id: "b", status: "started", parentId: "sub" })).toBe(false);
	});

	test("a renderer that throws falls back to the default row; later it keeps the earlier element", () => {
		const { box, feed } = setup();
		const orig = console.error;
		console.error = () => {};
		let fail = true;
		setToolRenderer("form", () => {
			if (fail) throw new Error("boom");
			return new Node("ok", box) as never;
		});
		expect(feed({ id: "a", status: "started" })).toBe(false);
		fail = false;
		feed({ id: "b", status: "started" });
		fail = true;
		expect(feed({ id: "b", status: "completed" })).toBe(true);
		console.error = orig;
		expect(box.map((n) => n.label)).toEqual(["ok"]);
	});

	test("a non-element return (a Promise from an async renderer) is a failure, not an element", () => {
		const { box, feed } = setup();
		const orig = console.error;
		console.error = () => {};
		setToolRenderer("form", (async () => new Node("x", box)) as never);
		expect(feed({ id: "a", status: "started" })).toBe(false);
		expect(box).toEqual([]);
		setToolRenderer("form", (c) => (c.status === "started" ? (new Node("ok", box) as never) : (Promise.resolve() as never)));
		feed({ id: "b", status: "started" });
		expect(feed({ id: "b", status: "completed" })).toBe(true);
		console.error = orig;
		expect(box.map((n) => n.label)).toEqual(["ok"]);
	});

	test("calls record their turn", () => {
		const { calls, feed } = setup();
		setToolRenderer("form", () => undefined);
		feed({ id: "a", status: "started" });
		expect(calls.get("a")?.turn).toBe(1);
	});

	test("removing the renderer affects only later calls", () => {
		const { box, feed } = setup();
		setToolRenderer("form", () => new Node("x", box) as never);
		feed({ id: "a", status: "started" });
		setToolRenderer("form", undefined);
		expect(feed({ id: "a", status: "completed" })).toBe(true);
		expect(feed({ id: "c", status: "started" })).toBe(false);
	});

	test("repeated started events with the same input do not re-render", () => {
		const { box, feed } = setup();
		let n = 0;
		setToolRenderer("form", () => {
			n++;
			return new Node("card", box) as never;
		});
		feed({ id: "a", status: "started", input: { q: 1 } });
		feed({ id: "a", status: "started", input: { q: 1 } });
		feed({ id: "a", status: "started" });
		expect(n).toBe(1);
		feed({ id: "a", status: "started", input: { q: 2 } });
		expect(n).toBe(2);
		expect(box).toHaveLength(1);
	});

	test("running calls are rendered as stopped when the turn ends", () => {
		const { box, feed, stop } = setup();
		const seen: string[] = [];
		setToolRenderer("form", (c) => {
			seen.push(c.status);
			return new Node(c.status, box) as never;
		});
		feed({ id: "a", status: "started" });
		feed({ id: "b", status: "started" });
		feed({ id: "b", status: "completed" });
		stop();
		stop();
		expect(seen).toEqual(["started", "started", "completed", "stopped"]);
		expect(box.map((n) => n.label).toSorted()).toEqual(["completed", "stopped"]);
	});

	test("a finish event without input keeps the input when its element went away", () => {
		const { box, feed } = setup();
		const seen: unknown[] = [];
		setToolRenderer("form", (c) => {
			seen.push(c.input);
			return new Node("x", box) as never;
		});
		feed({ id: "a", status: "started", input: { q: 1 } });
		(box[0] as unknown as Node).connected = false;
		box.length = 0; // its element went away, the call is still known
		feed({ id: "a", status: "completed" });
		expect(seen).toEqual([{ q: 1 }, { q: 1 }]);
		expect(box).toHaveLength(1); // the new element was placed again
	});

	test("removed fires on prune and clear, with the last-known info, only for calls that had an element", () => {
		const { box, calls, feed } = setup();
		const gone: ToolCallInfo[] = [];
		setToolRenderer("form", (c) => (c.id === "none" ? undefined : (new Node(c.id, box) as never)), { removed: (c) => gone.push(c) });
		feed({ id: "a", status: "started", input: { q: 1 } });
		feed({ id: "a", status: "completed", output: "yes" });
		feed({ id: "none", status: "started" });
		pruneCustomCalls(calls, () => false);
		expect(gone).toEqual([{ role: "main", id: "a", name: "form", input: { q: 1 }, output: "yes", status: "completed", replay: false }]);
		feed({ id: "b", status: "started" });
		feed({ id: "c", status: "started" });
		clearCustomCalls(calls, true);
		expect(gone.slice(1).map((c) => [c.id, c.replay])).toEqual([["b", true], ["c", true]]);
		expect(calls.size).toBe(0);
	});

	test("removed does not fire on re-renders, replaced or dropped elements, or for kept turns", () => {
		const { box, calls, feed } = setup();
		let n = 0;
		let fire = 0;
		setToolRenderer("form", () => (n++ === 2 ? undefined : (new Node("x", box) as never)), { removed: () => fire++ });
		feed({ id: "a", status: "started" });
		feed({ id: "a", status: "completed" });
		feed({ id: "a", status: "failed" });
		pruneCustomCalls(calls, () => true);
		expect(fire).toBe(0);
	});

	test("the callback is the one the call was rendered with, and a throwing one is logged", () => {
		const { box, calls, feed } = setup();
		const orig = console.error;
		const logged: unknown[] = [];
		console.error = (...a: unknown[]) => void logged.push(a);
		const first: string[] = [];
		setToolRenderer("form", () => new Node("x", box) as never, { removed: (c) => first.push(c.id) });
		feed({ id: "a", status: "started" });
		setToolRenderer("form", () => new Node("y", box) as never, { removed: () => assertNever() });
		feed({ id: "b", status: "started" });
		setToolRenderer("form", undefined);
		pruneCustomCalls(calls, () => false);
		console.error = orig;
		expect(first).toEqual(["a"]);
		expect(logged).toHaveLength(1);
	});
});

function assertNever(): never {
	throw new Error("boom");
}
