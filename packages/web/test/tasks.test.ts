import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { BackgroundTask, Role } from "@get-ouroboros/ouroboros-protocol";

// A minimal DOM for tasks.ts: elements with children, classes, a dataset, ".class" queries and containment.
class Elem {
	parent: Elem | null = null;
	children: Elem[] = [];
	attrs: Record<string, string> = {};
	dataset: Record<string, string> = {};
	listeners: Record<string, ((ev: unknown) => void)[]> = {};
	className = "";
	title = "";
	hidden = false;
	disabled = false;
	type = "";
	attached = false;
	own = "";
	/** Parsing markup is faked: any assigned HTML becomes one svg child. */
	set innerHTML(_v: string) {
		this.children = [];
		this.append(new Elem("svg"));
	}
	get firstElementChild(): Elem | null {
		return this.children[0] ?? null;
	}
	get firstChild(): Elem | null {
		return this.children[0] ?? null;
	}
	cloneNode(): Elem {
		const c = new Elem(this.tag);
		c.attrs = { ...this.attrs };
		c.dataset = { ...this.dataset };
		c.className = this.className;
		for (const k of this.children) c.append(k.cloneNode());
		return c;
	}
	constructor(public tag: string) {}
	get classList() {
		return { add: (c: string) => (this.className = `${this.className} ${c}`.trim()), contains: (c: string) => this.className.split(" ").includes(c) };
	}
	get isConnected(): boolean {
		return this.attached || (this.parent?.isConnected ?? false);
	}
	get textContent(): string {
		return this.own + this.children.map((c) => c.textContent).join("");
	}
	set textContent(v: string) {
		this.children = [];
		this.own = v;
	}
	setAttribute(k: string, v: string) {
		this.attrs[k] = v;
	}
	addEventListener(t: string, f: (ev: unknown) => void) {
		(this.listeners[t] ??= []).push(f);
	}
	append(...ns: Elem[]) {
		for (const n of ns) {
			n.remove();
			n.parent = this;
			this.children.push(n);
		}
	}
	appendChild<T extends Elem>(n: T): T {
		this.append(n);
		return n;
	}
	replaceChildren(...ns: Elem[]) {
		for (const c of this.children) c.parent = null;
		this.children = [];
		this.own = "";
		this.append(...ns);
	}
	before(n: Elem) {
		n.remove();
		n.parent = this.parent;
		this.parent!.children.splice(this.parent!.children.indexOf(this), 0, n);
	}
	remove() {
		this.parent?.children.splice(this.parent.children.indexOf(this), 1);
		this.parent = null;
	}
	contains(n: Elem | null): boolean {
		for (let x = n; x; x = x.parent) if (x === this) return true;
		return false;
	}
	querySelector(sel: string): Elem | null {
		const cls = sel.slice(1);
		for (const c of this.children) {
			if (c.className.split(" ").includes(cls)) return c;
			const f = c.querySelector(sel);
			if (f) return f;
		}
		return null;
	}
	click() {
		for (const f of this.listeners.click ?? []) f({ preventDefault() {} });
	}
}

// The fake document is installed per test and the previous one restored, so other test files' documents are untouched.
const g = globalThis as Record<string, unknown>;
let savedDocument: unknown;
beforeEach(() => {
	savedDocument = g.document;
	g.document = { title: "Ouroboros", createElement: (tag: string) => new Elem(tag), createElementNS: (_ns: string, tag: string) => new Elem(tag) };
});
const sent: unknown[] = [];
// An open socket that records what the page sends, so the client's `send` runs for real.
const { configureConnection, connect } = await import("@get-ouroboros/ouroboros-client");
configureConnection({ host: "localhost", secure: false, serverAuth: true, createSocket: () => ({ readyState: 1, send: (data: string) => sent.push(JSON.parse(data)), close: () => {} }) as unknown as WebSocket });
connect({ message: () => {}, open: () => {}, close: () => {} });
// CSS modules are file paths under bun test; make each class name its own key.
mock.module("../src/tasks.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
mock.module("../src/controls.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
const { clearTasks, endTasks, removeTask, taskEvent, wakeupState } = await import("../src/tasks.ts");

let n = 0;
function makePane() {
	const top = new Elem("div");
	top.attached = true;
	const log = top.appendChild(new Elem("div"));
	const busy = top.appendChild(new Elem("div"));
	return { role: `r${n++}` as Role, busy: busy as unknown as HTMLElement, log: log as unknown as HTMLElement, top, logEl: log };
}
const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({ id: "t1", status: "running", kind: "local_bash", description: "sleep", startedAt: 1000, ...over });
const rows = (p: ReturnType<typeof makePane>) => p.top.children.filter((c) => c.className === "strip");
const stripOf = (p: ReturnType<typeof makePane>) => rows(p)[0]!;
const stopBtn = (e: Elem) => e.querySelector(".stop");
const placer = (p: ReturnType<typeof makePane>) => {
	const placed: Elem[] = [];
	return { placed, place: (c: HTMLElement) => (p.logEl.append(c as unknown as Elem), placed.push(c as unknown as Elem)) };
};

/** Lets a clipboard write's promise callbacks run. */
const settle = async () => {
	for (let i = 0; i < 3; i++) await Promise.resolve();
};

const panes: ReturnType<typeof makePane>[] = [];
const mk = () => panes[panes.push(makePane()) - 1]!;
afterEach(() => {
	for (const p of panes) clearTasks(p);
	panes.length = 0;
	sent.length = 0;
	g.document = savedDocument;
});

describe("background task strip and chat cards", () => {
	test("a running task is a strip row with a Stop button, and the strip shows", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		const s = stripOf(p);
		expect(s.hidden).toBe(false);
		expect(s.textContent).toContain("1 background task running");
		const stop = stopBtn(s)!;
		expect(stop).not.toBeNull();
		stop.click();
		expect(sent).toEqual([{ type: "stopTask", role: p.role, taskId: "t1" }]);
		expect(placed).toHaveLength(0);
	});

	test("a finished event drops the strip row and places a collapsed card without Stop", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		taskEvent(p, task({ status: "completed", endedAt: 6000, output: "done" }), place);
		const s = stripOf(p);
		expect(s.hidden).toBe(true);
		expect(s.querySelector(".task")).toBeNull();
		expect(placed).toHaveLength(1);
		const card = placed[0]!;
		expect(stopBtn(card)).toBeNull();
		expect(card.dataset.status).toBe("completed");
		expect((card as unknown as { open?: boolean }).open).toBeUndefined();
		expect(card.querySelector(".time")!.textContent).toBe("5s");
		expect(card.querySelector(".stateText")!.textContent).toBe("");
		expect((card.querySelector(".mark")!.children[0] as Elem).dataset.dot).toBe("check");
		expect(card.querySelector(".chev")!.children).toHaveLength(1);
		expect(card.querySelector(".name")!.textContent).toBe("Shell");
		expect(card.textContent).toContain("done");
	});

	test("a running row shows a spinner mark, its command's first line and a chevron", () => {
		const p = mk();
		const { place } = placer(p);
		taskEvent(p, task({ command: "echo one\necho two" }), place);
		const row = stripOf(p).querySelector(".task")!;
		expect(row.querySelector(".cmd")!.textContent).toBe("echo one");
		expect(row.querySelector(".mark")!.children).toHaveLength(1);
		expect((row.querySelector(".mark")!.children[0] as Elem).dataset.dot).toBeUndefined();
		expect(row.querySelector(".chev")!.children).toHaveLength(1);
	});

	test("a description that is the command is not repeated as the command line, nor in the header's tooltip", () => {
		const p = mk();
		const { place } = placer(p);
		taskEvent(p, task({ description: "sleep 5", command: "sleep 5\n" }), place);
		const row = stripOf(p).querySelector(".task")!;
		expect(row.querySelector(".cmd")!.textContent).toBe("");
		expect(row.children[0]!.title).toBe("sleep 5");
		expect(row.title).toBe("");
	});

	test("a failed task shows the fail dot and Failed", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ status: "failed", endedAt: 3000 }), place);
		const card = placed[0]!;
		expect((card.querySelector(".mark")!.children[0] as Elem).dataset.dot).toBe("fail");
		expect(card.querySelector(".stateText")!.textContent).toBe("Failed");
		expect(card.querySelector(".time")!.textContent).toBe("2s");
	});

	test("a completed task with no known duration says Completed", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ status: "completed", startedAt: undefined }), place);
		expect(placed[0]!.querySelector(".stateText")!.textContent).toBe("Completed");
		expect(placed[0]!.querySelector(".time")!.textContent).toBe("");
	});

	test("command and output blocks have Copy buttons that copy the raw text", async () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		taskEvent(p, task({ status: "completed", endedAt: 6000, command: "echo hi", output: "hi\n" }), place);
		const card = placed[0]!;
		const buttons: Elem[] = [];
		const walk = (e: Elem) => {
			for (const c of e.children) {
				if (c.className.split(" ").includes("copy")) buttons.push(c);
				else walk(c);
			}
		};
		walk(card);
		expect(buttons.map((b) => b.attrs["aria-label"])).toEqual(["Copy command", "Copy output"]);
		const written: string[] = [];
		const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: (t: string) => (written.push(t), Promise.resolve()) } }, configurable: true });
		// The check mark's reset timers are caught and run here, so none fires after this test's document is gone.
		const timers = new Map<number, () => void>();
		let nextTimer = 0;
		const { setTimeout: savedSet, clearTimeout: savedClear } = globalThis;
		globalThis.setTimeout = ((f: () => void) => (timers.set(++nextTimer, f), nextTimer)) as unknown as typeof setTimeout;
		globalThis.clearTimeout = ((id: number) => timers.delete(id)) as unknown as typeof clearTimeout;
		try {
			buttons[0]!.click();
			buttons[1]!.click();
			await settle();
			expect(written).toEqual(["echo hi", "hi\n"]);
			expect(buttons.map((b) => b.title)).toEqual(["Copied", "Copied"]);
			// Copying again restarts the check mark's timer rather than leaving the first one to cut it short.
			buttons[1]!.click();
			await settle();
			expect(timers.size).toBe(2);
			for (const f of timers.values()) f();
			timers.clear();
			expect(buttons.map((b) => b.title)).toEqual(["Copy", "Copy"]);
		} finally {
			globalThis.setTimeout = savedSet;
			globalThis.clearTimeout = savedClear;
			if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav);
			else delete (globalThis as Record<string, unknown>).navigator;
		}
	});

	test("a finished event without a strip makes no strip", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ status: "failed", endedAt: 2000 }), place);
		expect(rows(p)).toHaveLength(0);
		expect(placed).toHaveLength(1);
	});

	test("a second final event updates the card in place", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ status: "completed", endedAt: 2000 }), place);
		taskEvent(p, task({ status: "completed", endedAt: 2000, output: "late output" }), place);
		expect(placed).toHaveLength(1);
		expect(placed[0]!.textContent).toContain("late output");
	});

	test("endTasks live stamps endedAt and places stopped cards", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		endTasks(p, place, false);
		expect(placed).toHaveLength(1);
		expect(placed[0]!.dataset.status).toBe("stopped");
		expect(placed[0]!.querySelector(".stateText")!.textContent).toBe("Stopped");
		expect(placed[0]!.querySelector(".time")!.textContent).toMatch(/^\d/);
		expect(stripOf(p).hidden).toBe(true);
		expect(stripOf(p).querySelector(".task")).toBeNull();
	});

	test("endTasks while replaying invents no duration", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		endTasks(p, place, true);
		expect(placed).toHaveLength(1);
		expect(placed[0]!.querySelector(".stateText")!.textContent).toBe("Stopped");
		expect(placed[0]!.querySelector(".time")!.textContent).toBe("");
	});

	test("removeTask removes the strip row and the chat card", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ id: "a" }), place);
		taskEvent(p, task({ id: "b", status: "completed", endedAt: 2000 }), place);
		removeTask(p, "a");
		removeTask(p, "b");
		expect(stripOf(p).querySelector(".task")).toBeNull();
		expect(p.logEl.children).toHaveLength(0);
		// a later final event for it makes a fresh card
		taskEvent(p, task({ id: "b", status: "completed", endedAt: 2000 }), place);
		expect(placed).toHaveLength(2);
	});

	test("a card the log lost is made again", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ status: "completed", endedAt: 2000 }), place);
		p.logEl.replaceChildren();
		taskEvent(p, task({ status: "completed", endedAt: 2000 }), place);
		expect(placed).toHaveLength(2);
	});

	test("clearTasks empties the strip and forgets the cards", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ id: "a" }), place);
		taskEvent(p, task({ id: "b", status: "completed", endedAt: 2000 }), place);
		clearTasks(p);
		expect(stripOf(p).hidden).toBe(true);
		expect(stripOf(p).querySelector(".task")).toBeNull();
		taskEvent(p, task({ id: "b", status: "completed", endedAt: 2000 }), place);
		expect(placed).toHaveLength(2);
	});

	test("a detached task has no Stop button, shows its short ref and a hint, and survives endTasks", () => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task({ id: "d", detached: true, ref: "conv-1/task-25" }), place);
		taskEvent(p, task({ id: "n" }), place);
		const s = stripOf(p);
		expect(s.textContent).toContain("task-25");
		expect(s.textContent).toContain("keeps going after the turn ends");
		expect(s.children[1]!.children[0]!.querySelector(".stop")).toBeNull();
		endTasks(p, place, false);
		expect(placed).toHaveLength(1);
		expect(placed[0]!.dataset.status).toBe("stopped");
		expect(s.hidden).toBe(false);
		expect(s.textContent).toContain("1 background task running");
		// its final event, after the turn ended, moves it into the chat
		taskEvent(p, task({ id: "d", detached: true, ref: "conv-1/task-25", status: "completed", endedAt: 9000, output: "ok" }), place);
		expect(placed).toHaveLength(2);
		expect(placed[1]!.dataset.status).toBe("completed");
		expect(s.hidden).toBe(true);
	});

	test("clearTasks clears detached tasks too", () => {
		const p = mk();
		const { place } = placer(p);
		taskEvent(p, task({ detached: true }), place);
		clearTasks(p);
		expect(stripOf(p).hidden).toBe(true);
	});
});

describe("a finished shell task's summary", () => {
	const card = (over: Partial<BackgroundTask>) => {
		const p = mk();
		const { placed, place } = placer(p);
		taskEvent(p, task(), place);
		taskEvent(p, task({ status: "completed", endedAt: 6000, ...over }), place);
		return placed[0]!;
	};
	const summaryOf = (over: Partial<BackgroundTask>) => card(over).querySelector(".summary")?.textContent;

	test("drops the command the SDK's summary repeats", () => {
		const command = "cd /x && cat > a.swift <<'EOF'\nimport SwiftUI\nEOF";
		expect(summaryOf({ command, summary: `Background command "${command}" completed (exit code 0)` })).toBe("Background command completed (exit code 0)");
		expect(summaryOf({ command, summary: `Background command "${command}" failed with exit code 1` })).toBe("Background command failed with exit code 1");
	});

	test("matches a command that ends in a newline", () => {
		const command = "cat > a.swift <<'EOF'\nimport SwiftUI\nEOF\n";
		expect(summaryOf({ command, summary: `Background command "${command}" completed (exit code 0)` })).toBe("Background command completed (exit code 0)");
	});

	test("leaves a summary alone when the command only appears inside its words", () => {
		expect(summaryOf({ command: "sh", summary: "Using Bash" })).toBe("Using Bash");
		expect(summaryOf({ command: "ed", summary: "Stopped by an agy restart" })).toBe("Stopped by an agy restart");
		expect(summaryOf({ command: "build", summary: "Watching the build" })).toBe("Watching the build");
	});

	test("a summary that is only the quoted command falls back to the no-output note", () => {
		const c = card({ command: "ls", summary: '"ls"' });
		expect(c.querySelector(".summary")).toBeNull();
		expect(c.querySelector(".empty")!.textContent).toBe("Completed; no output.");
	});
});

const wk = (p: ReturnType<typeof makePane>) => p.top.children.find((c) => c.className === "wakeup");

describe("pending wakeup row", () => {
	afterEach(() => {
		for (const p of panes) wakeupState(p, undefined);
	});

	test("appears with a countdown and reason, updates in place and disappears", () => {
		const p = mk();
		wakeupState(p, { at: Date.now() + 725_000, prompt: "go", reason: "waiting for CI" });
		const row = wk(p)!;
		expect(row.textContent).toContain("Wakes up in 12:0");
		expect(row.textContent).toContain("waiting for CI");
		expect(row.querySelector(".desc")!.title).toBe("waiting for CI");
		wakeupState(p, { at: Date.now() + 60_000, prompt: "go" });
		expect(wk(p)).toBe(row);
		expect(row.textContent).toContain("Wakes up in 1:00");
		expect(row.textContent).not.toContain("waiting for CI");
		wakeupState(p, undefined);
		expect(wk(p)).toBeUndefined();
	});

	test("stays at now once the time has passed", () => {
		const p = mk();
		wakeupState(p, { at: Date.now() - 5000, prompt: "go" });
		expect(wk(p)!.textContent).toContain("Wakes up now");
	});

	test("clearTasks removes the row (a session switch to one without the role)", () => {
		const p = mk();
		wakeupState(p, { at: Date.now() + 60_000, prompt: "go" });
		clearTasks(p);
		expect(wk(p)).toBeUndefined();
	});

	test("the cancel button sends cancelWakeup", () => {
		const p = mk();
		wakeupState(p, { at: Date.now() + 60_000, prompt: "go" });
		wk(p)!.querySelector(".stop")!.click();
		expect(sent).toEqual([{ type: "cancelWakeup", role: p.role }]);
	});
});
