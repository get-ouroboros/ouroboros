import { describe, expect, test } from "bun:test";

// extend pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
const sent: { type: string; id?: string }[] = [];
const { mock } = await import("bun:test");
mock.module("../src/connection.ts", () => ({ sessionId: undefined, switchSession: () => {}, isOnline: () => true, send: (m: { type: string; id?: string }) => sent.push(m) }));
const { addComposerButton, addHeaderButton, addPanel, bindSessionGroupLabel, setSessionGroupLabel, isPending, placeComposerButtons, setComposerText, dispatchCustom, dockFits, dockWidth, notifyConnection, observeMessage, onServerMessage, request, RequestRejected, sendCustom } =
	await import("../src/extend.ts");

describe("onServerMessage", () => {
	test("every observer of a known type runs, none replacing another", () => {
		const seen: string[] = [];
		const offA = onServerMessage("rejected", () => seen.push("a"));
		const offB = onServerMessage("rejected", () => seen.push("b"));
		observeMessage({ type: "rejected" });
		offA();
		observeMessage({ type: "rejected" });
		offB();
		observeMessage({ type: "rejected" });
		expect(seen).toEqual(["a", "b", "b"]);
	});

	test("one observer throwing does not stop the others", () => {
		const seen: string[] = [];
		const orig = console.error;
		console.error = () => {};
		const off1 = onServerMessage("state", () => {
			throw new Error("boom");
		});
		const off2 = onServerMessage("state", () => seen.push("ok"));
		observeMessage({ type: "state" });
		console.error = orig;
		off1();
		off2();
		expect(seen).toEqual(["ok"]);
	});

	test("a custom type has one handler: the latest registration", () => {
		const seen: string[] = [];
		const offA = onServerMessage("workspace", () => seen.push("a"));
		const offB = onServerMessage("workspace", () => seen.push("b"));
		expect(dispatchCustom({ type: "workspace" })).toBe(true);
		offB();
		expect(dispatchCustom({ type: "workspace" })).toBe(true);
		offA();
		expect(dispatchCustom({ type: "workspace" })).toBe(false);
		expect(seen).toEqual(["b", "a"]);
	});
});

describe("dockFits", () => {
	test("docks only when the panes keep at least 360px", () => {
		expect(dockFits(780, 0)).toBe(true);
		expect(dockFits(720, 0)).toBe(true);
		expect(dockFits(719, 0)).toBe(false);
		expect(dockFits(1028, 248)).toBe(true);
		expect(dockFits(1024, 248)).toBe(true);
		expect(dockFits(967, 248)).toBe(false);
		expect(dockFits(640, 0)).toBe(false);
	});
});

describe("dockWidth", () => {
	test("narrows from 420px down to 360px before giving up", () => {
		expect(dockWidth(1440, 248)).toBe(420);
		expect(dockWidth(1024, 248)).toBe(416);
		expect(dockWidth(968, 248)).toBe(360);
		expect(dockWidth(967, 248)).toBe(0);
	});
});

describe("request ids", () => {
	test("sendCustom sends and returns a generated string id, keeping a given one", () => {
		const id = sendCustom({ type: "ping" });
		expect(typeof id).toBe("string");
		expect(sent.at(-1)).toEqual({ type: "ping", id });
		expect(sendCustom({ type: "ping", id: "mine" })).toBe("mine");
		expect(sendCustom({ type: "ping" })).not.toBe(id);
	});

	test("request resolves with the reply echoing its id", async () => {
		const p = request({ type: "listModels" });
		const id = sent.at(-1)!.id!;
		observeMessage({ type: "models", id: "other" } as never);
		observeMessage({ type: "models", id } as never);
		expect(await p).toEqual({ type: "models", id });
	});

	test("request rejects on rejected with its id, and on disconnect", async () => {
		const p = request({ type: "setWish" });
		const id = sent.at(-1)!.id!;
		dispatchCustom({ type: "rejected", id, message: "no" } as never);
		const err = await p.catch((e) => e);
		expect(err).toBeInstanceOf(RequestRejected);
		expect(err.message).toBe("no");
		const q = request({ type: "setWish" });
		notifyConnection(false);
		await expect(q).rejects.toThrow("connection lost");
	});

	test("request rejects with the abort reason and forgets the entry, even with timeoutMs 0", async () => {
		const ac = new AbortController();
		const p = request({ type: "setWish" }, { timeoutMs: 0, signal: ac.signal });
		const id = sent.at(-1)!.id!;
		expect(isPending(id)).toBe(true);
		ac.abort(new Error("gone"));
		await expect(p).rejects.toThrow("gone");
		expect(isPending(id)).toBe(false);
		// A late reply is ignored.
		observeMessage({ type: "ok", id } as never);
	});

	test("an already aborted signal rejects without sending", async () => {
		const n = sent.length;
		await expect(request({ type: "x" }, { signal: AbortSignal.abort(new Error("early")) })).rejects.toThrow("early");
		expect(sent.length).toBe(n);
	});

	test("settling removes the abort listener", async () => {
		const ac = new AbortController();
		const p = request({ type: "y" }, { signal: ac.signal });
		observeMessage({ type: "ok", id: sent.at(-1)!.id! } as never);
		await p;
		ac.abort();
		expect(await p).toMatchObject({ type: "ok" });
	});
});

/** Just enough DOM for ensureShell and the header buttons. */
class FakeEl {
	id = "";
	className = "";
	textContent: string | null = "";
	title = "";
	type = "";
	hidden = false;
	tabIndex = 0;
	parent?: FakeEl;
	children: FakeEl[] = [];
	attrs: Record<string, string> = {};
	listeners: Record<string, ((e: unknown) => void)[]> = {};
	constructor(readonly tagName: string) {}
	classList = { add: (c: string) => (this.className += ` ${c}`) };
	setAttribute(k: string, v: string) {
		this.attrs[k] = v;
	}
	insert(c: FakeEl, at: number) {
		c.parent = this;
		this.children.splice(at, 0, c);
		return c;
	}
	append(...cs: FakeEl[]) {
		for (const c of cs) this.insert(c, this.children.length);
	}
	appendChild(c: FakeEl) {
		return this.insert(c, this.children.length);
	}
	prepend(c: FakeEl) {
		this.insert(c, 0);
	}
	get nextElementSibling() {
		const sibs = this.parent?.children ?? [];
		return sibs[sibs.indexOf(this) + 1] ?? null;
	}
	before(...cs: FakeEl[]) {
		for (const c of cs) {
			c.remove();
			this.parent!.insert(c, this.parent!.children.indexOf(this));
		}
	}
	remove() {
		if (!this.parent) return;
		this.parent.children.splice(this.parent.children.indexOf(this), 1);
		this.parent = undefined;
	}
	after(c: FakeEl) {
		this.parent!.insert(c, this.parent!.children.indexOf(this) + 1);
	}
	insertBefore(c: FakeEl, ref: FakeEl) {
		return this.insert(c, this.children.indexOf(ref));
	}
	querySelector(tag: string) {
		return this.children.find((c) => c.tagName === tag) ?? null;
	}
	addEventListener(type: string, fn: (e: unknown) => void) {
		(this.listeners[type] ??= []).push(fn);
	}
	/** For the panel tests: focus, containment and the few layout calls a panel makes. */
	focus() {
		(g.document as { activeElement?: FakeEl }).activeElement = this;
	}
	contains(other: FakeEl | null | undefined): boolean {
		for (let e = other; e; e = e.parent) if (e === this) return true;
		return false;
	}
	style = { setProperty() {}, removeProperty() {} };
	hasAttribute(k: string) {
		return k in this.attrs;
	}
	removeAttribute(k: string) {
		delete this.attrs[k];
	}
	toggleAttribute(k: string, on: boolean) {
		if (on) this.attrs[k] = "";
		else delete this.attrs[k];
	}
	getBoundingClientRect() {
		return { bottom: 40, width: 0 };
	}
	*all(): Generator<FakeEl> {
		yield this;
		for (const c of this.children) yield* c.all();
	}
}

describe("addHeaderButton", () => {
	test("adds header buttons and panel buttons before the cwd in call order", () => {
		const saved = g.document;
		g.Element ??= FakeEl;
		const html = new FakeEl("html");
		const body = html.appendChild(new FakeEl("body"));
		g.document = {
			title: "T",
			body,
			createElement: (tag: string) => new FakeEl(tag),
			createElementNS: (_: string, tag: string) => new FakeEl(tag),
			getElementById: (id: string) => [...html.all()].find((e) => e.id === id) ?? null,
		};
		try {
			let clicks = 0;
			const runHandle = addHeaderButton({ id: "run", label: "Run", primary: true, icon: "stop", onClick: () => clicks++ });
			const run = runHandle.button as unknown as FakeEl;
			const panel = addPanel({ id: "p", label: "P" });
			const plain = addHeaderButton({ id: "plain", label: "Plain", title: "Tip" }).button as unknown as FakeEl;
			const top = (g.document as { getElementById: (id: string) => FakeEl }).getElementById("top");
			const ids = top.children.map((c) => c.id || c.attrs["aria-label"] || c.tagName);
			expect(ids).toEqual(["h1", "flash", "outdated", "conn", "header-run", "P", "header-plain", "cwd"]);
			expect(panel.button as unknown).toBe(top.children[5]);
			expect(run.attrs["aria-label"]).toBe("Run");
			expect(run.title).toBe("Run");
			expect(plain.title).toBe("Tip");
			// CSS module classes are undefined under bun test; check the structure instead.
			expect(run.children.map((c) => c.tagName)).toEqual(["svg", "span", "span"]);
			expect(plain.children.map((c) => c.tagName)).toEqual(["span", "span"]);
			// setBadge after setLabel names the button with the current label.
			runHandle.setLabel("Continue", "Continue the run");
			expect(run.children[1]!.textContent).toBe("Continue");
			expect(run.title).toBe("Continue the run");
			runHandle.setBadge("2", "2 waiting");
			expect(run.attrs["aria-label"]).toBe("Continue, 2 waiting");
			expect(run.children[2]!.hidden).toBe(false);
			runHandle.setLabel("Run");
			expect(run.attrs["aria-label"]).toBe("Run, 2 waiting");
			expect(run.title).toBe("Run");
			runHandle.setBadge();
			expect(run.attrs["aria-label"]).toBe("Run");
			panel.setBadge("1");
			expect((panel.button as unknown as FakeEl).attrs["aria-label"]).toBe("P, 1");
			for (const fn of run.listeners.click!) fn({});
			expect(clicks).toBe(1);
		} finally {
			g.document = saved;
		}
	});
});

/** A fake page for `fn`, with panels a, b and c logging their opens and closes. */
function withPanels(fn: (p: Record<"a" | "b" | "c", ReturnType<typeof addPanel>>, log: string[], doc: { activeElement?: unknown }) => void) {
	const saved = { document: g.document, window: g.window };
	g.Element ??= FakeEl;
	const html = new FakeEl("html");
	const body = html.appendChild(new FakeEl("body"));
	const doc = {
		title: "T",
		body,
		documentElement: { clientWidth: 1440 },
		activeElement: body as unknown,
		createElement: (tag: string) => new FakeEl(tag),
		createElementNS: (_: string, tag: string) => new FakeEl(tag),
		getElementById: (id: string) => [...html.all()].find((e) => e.id === id) ?? null,
	};
	g.document = doc;
	g.window = { addEventListener() {}, removeEventListener() {} };
	const log: string[] = [];
	const make = (id: string) =>
		addPanel({
			id: `restore-${id}`,
			label: id,
			mode: id === "a" ? "docked" : "overlay",
			onOpen: () => log.push(`open ${id}`),
			onClose: (reason) => log.push(`close ${id} ${reason}`),
		});
	const p = { a: make("a"), b: make("b"), c: make("c") };
	try {
		fn(p, log, doc);
	} finally {
		for (const panel of Object.values(p)) panel.close();
		for (const panel of Object.values(p)) panel.close();
		g.document = saved.document;
		g.window = saved.window;
	}
}
const aside = (panel: ReturnType<typeof addPanel>) => (panel.body as unknown as FakeEl).parent!;
const pressEscape = (panel: ReturnType<typeof addPanel>) => {
	for (const fn of aside(panel).listeners.keydown!) fn({ key: "Escape", defaultPrevented: false, preventDefault() {} });
};
const click = (b: HTMLButtonElement) => {
	for (const fn of (b as unknown as FakeEl).listeners.click!) fn({});
};

describe("addPanel close reasons and restore", () => {
	test("opening another panel closes the open one as replaced; it comes back when that one is closed", () => {
		withPanels(({ a, b }, log) => {
			a.open();
			click(b.button);
			expect([a.isOpen, b.isOpen]).toEqual([false, true]);
			click(b.button);
			expect([a.isOpen, b.isOpen]).toEqual([true, false]);
			expect(log).toEqual(["open a", "close a replaced", "open b", "close b user", "open a"]);
			// Nothing waits any more: closing a just closes it.
			a.close();
			expect([a.isOpen, b.isOpen]).toEqual([false, false]);
			expect(log.at(-1)).toBe("close a user");
		});
	});

	test("Escape, the close button and close() all report user", () => {
		withPanels(({ a }, log) => {
			a.open();
			pressEscape(a);
			a.open();
			click(aside(a).children[0]!.children[1] as unknown as HTMLButtonElement);
			a.open();
			a.close();
			expect(log.filter((l) => l.startsWith("close"))).toEqual(["close a user", "close a user", "close a user"]);
		});
	});

	test("the returning panel takes focus only if focus was in the panel that closed", () => {
		withPanels(({ a, b }, _log, doc) => {
			a.open();
			b.open();
			expect(doc.activeElement).toBe(aside(b));
			pressEscape(b);
			expect(a.isOpen).toBe(true);
			expect(doc.activeElement).toBe(aside(a));
			b.open();
			// Focus on b's header button, outside the panel: it stays there.
			(b.button as unknown as FakeEl).focus();
			click(b.button);
			expect(a.isOpen).toBe(true);
			expect(doc.activeElement).toBe(b.button);
		});
	});

	test("closing the replaced panel meanwhile keeps it closed", () => {
		withPanels(({ a, b }, log) => {
			a.open();
			b.open();
			a.close();
			b.close();
			expect([a.isOpen, b.isOpen]).toEqual([false, false]);
			expect(log).toEqual(["open a", "close a replaced", "open b", "close b user"]);
		});
	});

	test("opening the replaced panel meanwhile cancels its return; the panel it replaces waits instead", () => {
		withPanels(({ a, b }, log) => {
			a.open();
			b.open();
			click(a.button);
			expect([a.isOpen, b.isOpen]).toEqual([true, false]);
			a.close();
			expect([a.isOpen, b.isOpen]).toEqual([false, true]);
			b.close();
			expect([a.isOpen, b.isOpen]).toEqual([false, false]);
			expect(log).toEqual(["open a", "close a replaced", "open b", "close b replaced", "open a", "close a user", "open b", "close b user"]);
		});
	});

	test("in a chain of replacements only the first panel comes back", () => {
		withPanels(({ a, b, c }, log) => {
			a.open();
			b.open();
			c.open();
			c.close();
			expect([a.isOpen, b.isOpen, c.isOpen]).toEqual([true, false, false]);
			expect(log).toEqual(["open a", "close a replaced", "open b", "close b replaced", "open c", "close c user", "open a"]);
		});
	});
});

describe("addComposerButton", () => {
	test("sits before Send in call order, follows a new Send, and can be removed", () => {
		const saved = g.document;
		g.document = { title: "T", createElement: (tag: string) => new FakeEl(tag), createElementNS: (_: string, tag: string) => new FakeEl(tag) };
		try {
			const bar = new FakeEl("div");
			const send = bar.appendChild(new FakeEl("send"));
			bar.appendChild(new FakeEl("stop"));
			const a = addComposerButton({ id: "a", label: "Start review" });
			placeComposerButtons(send as unknown as HTMLButtonElement);
			const b = addComposerButton({ id: "b", label: "B", primary: true });
			const order = (p: FakeEl) => p.children.map((c) => c.id || c.tagName);
			expect(order(bar)).toEqual(["composer-a", "composer-b", "send", "stop"]);
			placeComposerButtons(send as unknown as HTMLButtonElement);
			expect(order(bar)).toEqual(["composer-a", "composer-b", "send", "stop"]);
			// A rebuilt pane: the buttons move to its bar.
			const bar2 = new FakeEl("div");
			const send2 = bar2.appendChild(new FakeEl("send"));
			placeComposerButtons(send2 as unknown as HTMLButtonElement);
			expect(order(bar)).toEqual(["send", "stop"]);
			expect(order(bar2)).toEqual(["composer-a", "composer-b", "send"]);
			a.setLabel("Continue review");
			expect((a.button as unknown as FakeEl).attrs["aria-label"]).toBe("Continue review");
			a.remove();
			b.remove();
			expect(order(bar2)).toEqual(["send"]);
			placeComposerButtons(send2 as unknown as HTMLButtonElement);
			expect(order(bar2)).toEqual(["send"]);
		} finally {
			g.document = saved;
		}
	});
});

describe("setComposerText", () => {
	test("replaces or appends to the draft, notifies input, and focuses at the end", () => {
		const g2 = globalThis as unknown as { Event?: unknown };
		const savedEvent = g2.Event;
		g2.Event = class { constructor(public type: string) {} };
		try {
			placeComposerButtons(undefined, undefined);
			expect(setComposerText("x")).toBe(false);
			const events: string[] = [];
			let focused = false;
			let caret = -1;
			const input = {
				value: "old draft  ",
				dispatchEvent: (e: { type: string }) => events.push(e.type),
				focus: () => (focused = true),
				setSelectionRange: (a: number) => (caret = a),
			};
			placeComposerButtons(undefined, input as unknown as HTMLTextAreaElement);
			expect(setComposerText("finding", { keepDraft: true })).toBe(true);
			expect(input.value).toBe("old draft\n\nfinding");
			expect(events).toEqual(["input"]);
			expect(focused).toBe(true);
			expect(caret).toBe(input.value.length);
			focused = false;
			setComposerText("new", { focus: false });
			expect(input.value).toBe("new");
			expect(focused).toBe(false);
		} finally {
			g2.Event = savedEvent;
			placeComposerButtons(undefined, undefined);
		}
	});
});

describe("setSessionGroupLabel", () => {
	test("replaces the default heading and tells the bound sidebar", () => {
		const seen: string[] = [];
		try {
			expect(bindSessionGroupLabel((l: string) => seen.push(l))).toBe("Current directory");
			setSessionGroupLabel("");
			expect(seen).toEqual([""]);
			expect(bindSessionGroupLabel()).toBe("");
		} finally {
			bindSessionGroupLabel();
			setSessionGroupLabel("Current directory");
		}
	});
});
