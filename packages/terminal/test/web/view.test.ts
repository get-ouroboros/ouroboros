import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { resolve } from "node:path";

const VIEW = resolve(import.meta.dir, "../../src/web/view.ts");

// Real xterm under happy-dom. happy-dom has no layout, so the two things xterm's fit needs from one are supplied here: the cell size xterm's
// renderer would measure (`sizeCells`) and the container's CSS width/height. Its ResizeObserver and matchMedia are replaced with recording fakes.
// The DOM is registered for this file only (bun test shares one process): beforeAll registers, afterAll unregisters.

type ViewModule = typeof import("../../src/web/view.ts");
let createTerminalView: ViewModule["createTerminalView"];
let observers: FakeResizeObserver[] = [];
let schemeListeners = new Set<() => void>();

class FakeResizeObserver {
	targets = new Set<Element>();
	connected = true;
	constructor(private cb: (entries: { target: Element; contentRect: { width: number; height: number } }[]) => void) {
		observers.push(this);
	}
	observe(el: Element) {
		this.targets.add(el);
	}
	unobserve(el: Element) {
		this.targets.delete(el);
	}
	disconnect() {
		this.connected = false;
		this.targets.clear();
	}
	/** Reports each target with a `width`x`height` content box (0x0: hidden or collapsed). */
	fire(width = 800, height = 400) {
		if (this.connected) this.cb([...this.targets].map((target) => ({ target, contentRect: { width, height } })));
	}
}

beforeAll(async () => {
	GlobalRegistrator.register();
	globalThis.ResizeObserver = FakeResizeObserver as never;
	// Only the colour-scheme query is recorded; xterm's own (device pixel ratio) one gets inert listeners.
	globalThis.matchMedia = ((query: string) => {
		const track = query.includes("prefers-color-scheme");
		return {
			matches: false,
			media: query,
			addEventListener: (_: string, l: () => void) => track && schemeListeners.add(l),
			removeEventListener: (_: string, l: () => void) => track && schemeListeners.delete(l),
			addListener() {},
			removeListener() {},
		};
	}) as never;
	({ createTerminalView } = await import("../../src/web/view.ts"));
});
afterAll(() => GlobalRegistrator.unregister());

const mount = (width = 800, height = 400) => {
	const c = document.createElement("div");
	c.style.width = `${width}px`;
	c.style.height = `${height}px`;
	document.body.append(c);
	return c;
};

/** Gives the view's renderer a 10x20 cell, as a browser would measure, so fit has something to divide by. */
function sizeCells(v: { terminal: import("@xterm/xterm").Terminal }) {
	const cell = (v.terminal as any)["_core"]["_renderService"].dimensions.css.cell;
	cell.width = 10;
	cell.height = 20;
	v.terminal.element!.style.padding = "0px";
}

const written = (v: { write(d: string | Uint8Array, cb?: () => void): void }, data: string | Uint8Array) => new Promise<void>((r) => v.write(data, r));
const line = (v: { terminal: import("@xterm/xterm").Terminal }, y: number) => v.terminal.buffer.active.getLine(y)?.translateToString(true);
const key = (v: { terminal: import("@xterm/xterm").Terminal }, init: KeyboardEventInit & { keyCode?: number }, type = "keydown") => {
	const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
	if (init.keyCode !== undefined) Object.defineProperty(ev, "keyCode", { value: init.keyCode });
	v.terminal.textarea!.dispatchEvent(ev);
	return ev;
};

describe("createTerminalView", () => {
	test("mounts xterm in the container (the .xterm class the page's shortcuts look for)", () => {
		const c = mount();
		const v = createTerminalView(c);
		expect(v.element).toBe(c);
		expect(c.querySelector(".xterm")).not.toBeNull();
		expect(v.cols).toBe(80);
		expect(v.rows).toBe(24);
		v.dispose();
	});

	test("shows the cursor without focus, also after reset; a program can still hide it", async () => {
		const v = createTerminalView(mount());
		const core = (v.terminal as any)["_core"]["coreService"];
		await written(v, "");
		expect(document.activeElement).not.toBe(v.terminal.textarea);
		expect(core.isCursorInitialized).toBe(true);
		expect(v.terminal.buffer.active.type).toBe("normal");
		v.terminal.reset();
		await written(v, "$ ");
		expect(core.isCursorInitialized).toBe(true);
		expect(core.isCursorHidden).toBe(false);
		await written(v, "\x1b[?25l");
		expect(core.isCursorHidden).toBe(true);
		v.dispose();
	});

	test("reset shows a cursor a program hid; output after it can hide it again", async () => {
		const v = createTerminalView(mount());
		const core = (v.terminal as any)["_core"]["coreService"];
		await written(v, "\x1b[?25l");
		expect(core.isCursorHidden).toBe(true);
		v.reset();
		await written(v, "$ ");
		expect(core.isCursorHidden).toBe(false);
		v.reset();
		await written(v, "replayed\x1b[?25l");
		expect(core.isCursorHidden).toBe(true);
		v.dispose();
		v.reset();
	});

	test("write reaches the buffer, with a callback once parsed; Uint8Array works", async () => {
		const v = createTerminalView(mount());
		await written(v, "hi");
		expect(line(v, 0)).toBe("hi");
		await written(v, new TextEncoder().encode("\r\nbytes"));
		expect(line(v, 1)).toBe("bytes");
		v.dispose();
	});

	test("typed input, pastes and xterm's replies reach onData", async () => {
		const got: string[] = [];
		const v = createTerminalView(mount(), { onData: (d) => got.push(d) });
		v.terminal.input("ls", true);
		expect(got.join("")).toBe("ls");
		got.length = 0;
		// A device status report query: xterm answers through onData.
		await written(v, "\x1b[6n");
		expect(got.join("")).toBe("\x1b[1;1R");
		v.dispose();
	});

	test("onBinary", () => {
		const got: string[] = [];
		const v = createTerminalView(mount(), { onBinary: (d) => got.push(d) });
		(v.terminal as any)["_core"].coreService.triggerBinaryEvent("\xff");
		expect(got).toEqual(["\xff"]);
		v.dispose();
	});

	test("readOnly drops typed input", () => {
		const got: string[] = [];
		const v = createTerminalView(mount(), { onData: (d) => got.push(d), readOnly: true });
		v.terminal.input("x", true);
		key(v, { key: "a", keyCode: 65 });
		expect(got).toEqual([]);
		v.dispose();
	});

	test("resize fits to the container and reports the new size; a container without size is a no-op", () => {
		const sizes: { cols: number; rows: number }[] = [];
		const c = mount();
		const v = createTerminalView(c, { onResize: (s) => sizes.push(s) });
		v.resize(); // cell size unknown yet (no layout): nothing happens
		expect(sizes).toEqual([]);
		sizeCells(v);
		v.resize();
		// 800 - 14 (scrollbar) wide, 400 high.
		expect(sizes).toEqual([{ cols: 78, rows: 20 }]);
		expect([v.cols, v.rows]).toEqual([78, 20]);
		v.terminal.resize(100, 30);
		expect(sizes.at(-1)).toEqual({ cols: 100, rows: 30 });
		v.dispose();
	});

	test("the container's ResizeObserver fits, unless shouldFit says no", () => {
		observers = [];
		let allow = false;
		const sizes: { cols: number; rows: number }[] = [];
		const c = mount();
		const v = createTerminalView(c, { onResize: (s) => sizes.push(s), shouldFit: () => allow });
		sizeCells(v);
		expect(observers).toHaveLength(1);
		expect([...observers[0]!.targets]).toEqual([c]);
		observers[0]!.fire();
		expect(sizes).toEqual([]);
		allow = true;
		observers[0]!.fire();
		expect(sizes).toEqual([{ cols: 78, rows: 20 }]);
		v.dispose();
	});

	test("a collapsed or hidden container keeps the grid size instead of shrinking it to 2x1", () => {
		observers = [];
		const sizes: { cols: number; rows: number }[] = [];
		const c = mount();
		const v = createTerminalView(c, { onResize: (s) => sizes.push(s) });
		sizeCells(v);
		v.resize();
		expect(sizes).toEqual([{ cols: 78, rows: 20 }]);
		// Inside a display:none ancestor: the observer reports 0x0 while the computed px size stays.
		c.style.width = "400px";
		observers[0]!.fire(0, 0);
		// Collapsed to zero, or sized in % that doesn't resolve: neither the observer nor resize() fits.
		c.style.width = "0px";
		c.style.height = "0px";
		observers[0]!.fire();
		v.resize();
		c.style.width = "100%";
		c.style.height = "300px";
		v.resize();
		expect(sizes).toEqual([{ cols: 78, rows: 20 }]);
		expect([v.cols, v.rows]).toEqual([78, 20]);
		v.dispose();
	});

	test("passKey leaves keys to the page: xterm doesn't take them", () => {
		const got: string[] = [];
		const passed: string[] = [];
		const plain = createTerminalView(mount(), { onData: (d) => got.push(d) });
		key(plain, { key: "Enter", code: "Enter", keyCode: 13 });
		expect(got).toEqual(["\r"]);
		plain.dispose();
		got.length = 0;
		const v = createTerminalView(mount(), {
			onData: (d) => got.push(d),
			passKey: (ev) => {
				passed.push(ev.key);
				return ev.key === "Enter";
			},
		});
		key(v, { key: "Enter", code: "Enter", keyCode: 13 });
		expect(got).toEqual([]);
		key(v, { key: "a", code: "KeyA", keyCode: 65 });
		expect(got).toEqual(["a"]);
		expect(passed).toEqual(["Enter", "a"]);
		v.dispose();
	});

	test("Cmd+K clears screen and scrollback but keeps the prompt line, and is not sent", async () => {
		const got: string[] = [];
		const v = createTerminalView(mount(), { onData: (d) => got.push(d), scrollback: 100 });
		await written(v, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\r\n") + "\r\n$ ");
		expect(v.terminal.buffer.active.length).toBeGreaterThan(24);
		const ev = key(v, { key: "k", code: "KeyK", metaKey: true, keyCode: 75 });
		expect(ev.defaultPrevented).toBe(true);
		expect(got).toEqual([]);
		expect(v.terminal.buffer.active.length).toBe(24);
		expect(line(v, 0)).toBe("$ ");
		v.dispose();
	});

	test("Cmd+K in the alternate buffer leaves the screen alone; keyup does nothing", async () => {
		const v = createTerminalView(mount());
		await written(v, "text\x1b[?1049h\x1b[Hfull screen");
		expect(v.terminal.buffer.active.type).toBe("alternate");
		key(v, { key: "k", code: "KeyK", metaKey: true, keyCode: 75 });
		expect(line(v, 0)).toBe("full screen");
		v.dispose();
		const n = createTerminalView(mount());
		await written(n, Array.from({ length: 40 }, (_, i) => `l${i}`).join("\r\n"));
		const up = key(n, { key: "k", code: "KeyK", metaKey: true, keyCode: 75 }, "keyup");
		expect(up.defaultPrevented).toBe(true);
		expect(n.terminal.buffer.active.length).toBe(40);
		expect(line(n, 0)).toBe("l0");
		n.dispose();
	});

	test("clear() does what Cmd+K does", async () => {
		const v = createTerminalView(mount());
		await written(v, Array.from({ length: 40 }, (_, i) => `l${i}`).join("\r\n"));
		v.clear();
		expect(v.terminal.buffer.active.length).toBe(24);
		expect(line(v, 0)).toBe("l39");
		v.dispose();
	});

	test("Option+Left/Right send the shell's backward-word / forward-word, only in the normal buffer", async () => {
		const got: string[] = [];
		const v = createTerminalView(mount(), { onData: (d) => got.push(d) });
		key(v, { key: "ArrowLeft", code: "ArrowLeft", altKey: true, keyCode: 37 });
		key(v, { key: "ArrowRight", code: "ArrowRight", altKey: true, keyCode: 39 });
		expect(got).toEqual(["\x1bb", "\x1bf"]);
		got.length = 0;
		await written(v, "\x1b[?1049h");
		key(v, { key: "ArrowLeft", code: "ArrowLeft", altKey: true, keyCode: 37 });
		expect(got).toEqual(["\x1b[1;3D"]);
		v.dispose();
	});

	test("the colour scheme listener re-applies the theme, and dispose removes it", () => {
		schemeListeners = new Set();
		const v = createTerminalView(mount());
		expect(schemeListeners.size).toBe(1);
		const before = v.terminal.options.theme;
		[...schemeListeners][0]!();
		expect(v.terminal.options.theme).not.toBe(before);
		v.dispose();
		expect(schemeListeners.size).toBe(0);
	});

	test("dispose is idempotent, disconnects the observer and empties the container", () => {
		observers = [];
		const c = mount();
		const v = createTerminalView(c);
		expect(c.querySelector(".xterm")).not.toBeNull();
		v.dispose();
		v.dispose();
		expect(observers[0]!.connected).toBe(false);
		expect(c.querySelector(".xterm")).toBeNull();
		expect(c.children).toHaveLength(0);
		expect(() => v.resize()).not.toThrow();
		expect(() => v.clear()).not.toThrow();
	});

	test("two views side by side are independent", async () => {
		const a: string[] = [];
		const b: string[] = [];
		const va = createTerminalView(mount(), { onData: (d) => a.push(d) });
		const vb = createTerminalView(mount(), { onData: (d) => b.push(d) });
		await written(va, "alpha");
		await written(vb, "beta");
		expect(line(va, 0)).toBe("alpha");
		expect(line(vb, 0)).toBe("beta");
		va.terminal.input("x", true);
		expect(a.join("")).toBe("x");
		expect(b).toEqual([]);
		va.dispose();
		await written(vb, "!");
		expect(line(vb, 0)).toBe("beta!");
		vb.terminal.input("y", true);
		expect(b.join("")).toBe("y");
		vb.dispose();
	});
});

describe("importing the view registers nothing", () => {
	test("it loads in a runtime without DOM globals", async () => {
		const p = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const g = globalThis; const seen = ["document", "window", "matchMedia", "ResizeObserver"].filter((k) => k in g);
				if (seen.length) throw new Error("DOM globals present: " + seen);
				const m = await import(${JSON.stringify(VIEW)});
				console.log(Object.keys(m).sort().join(","));
				// xterm's own module keeps a bare bun process alive after its imports; not something the view does.
				process.exit(0);`,
			],
			{ stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } },
		);
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		expect({ code, out: out.trim(), err: err.includes("error") ? err : "" }).toEqual({ code: 0, out: "createTerminalView,terminalTheme", err: "" });
	});

	// The import graph of the bundled view: xterm and its stylesheet, ./terminalKeys.ts, and nothing of the server-shell panel or the web UI.
	test("its import graph has no web UI, panel, echo or replay modules", async () => {
		const r = await Bun.build({ entrypoints: [VIEW], target: "browser", metafile: true });
		expect(r.success).toBe(true);
		const inputs = Object.keys(r.metafile!.inputs);
		expect(inputs.some((i) => i.includes("@xterm/xterm"))).toBe(true);
		expect(inputs.some((i) => i.includes("@xterm/addon-fit"))).toBe(true);
		for (const bad of ["ouroboros-web", "packages/web/", "extend.ts", "localEcho", "replayGate", "terminal.module.css", "/web/terminal.ts", "/web/index.ts"]) {
			expect(inputs.filter((i) => i.includes(bad))).toEqual([]);
		}
		expect(inputs.filter((i) => !i.includes("node_modules")).map((i) => i.replace(/^.*\/src\//, "src/"))).toEqual(["src/web/view.ts", "src/web/terminalKeys.ts"]);
	});

	// CSP: the bundle must not need 'unsafe-eval'. xterm does create <style> elements at run time, so style-src needs 'unsafe-inline'.
	test("the bundle uses no eval or new Function", async () => {
		const r = await Bun.build({ entrypoints: [VIEW], target: "browser" });
		expect(r.success).toBe(true);
		const js = await Promise.all(r.outputs.filter((o) => o.kind === "entry-point" || o.path.endsWith(".js")).map((o) => o.text()));
		expect(js.length).toBeGreaterThan(0);
		for (const code of js) {
			expect(code).not.toMatch(/\beval\s*\(/);
			expect(code).not.toMatch(/new\s+Function\b/);
		}
	});
});
