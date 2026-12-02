import { describe, expect, test } from "bun:test";

// extend pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
const { dispatchCustom, dockFits, observeMessage, onServerMessage } = await import("../src/extend.ts");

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
		expect(dockFits(779, 0)).toBe(false);
		expect(dockFits(1028, 248)).toBe(true);
		expect(dockFits(900, 248)).toBe(false);
		expect(dockFits(640, 0)).toBe(false);
	});
});
