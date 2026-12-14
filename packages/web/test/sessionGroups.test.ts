import { afterEach, describe, expect, test } from "bun:test";
import type { SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { bindSessionGrouping, hostGroups, refreshSessionGrouping, setSessionGrouping, type HostSessionGroup } from "../src/sessionGroups.ts";

const sess = (id: string, cwd = "/w"): SessionSummary => ({ id, cwd }) as SessionSummary;
const [a, b, c] = [sess("a"), sess("b"), sess("c")];
const quiet = (fn: () => void) => {
	const orig = console.error;
	const calls: unknown[][] = [];
	console.error = (...args: unknown[]) => void calls.push(args);
	try {
		fn();
	} finally {
		console.error = orig;
	}
	return calls;
};

afterEach(() => {
	setSessionGrouping(undefined);
	bindSessionGrouping(() => {});
});

describe("hostGroups", () => {
	test("is undefined without a grouping, and again once it is cleared", () => {
		expect(hostGroups([a], "Here")).toBeUndefined();
		setSessionGrouping(() => []);
		expect(hostGroups([a], "Here")).toBeDefined();
		setSessionGrouping(undefined);
		expect(hostGroups([a], "Here")).toBeUndefined();
	});

	test("keeps the order, labels, titles, empty text and empty groups", () => {
		setSessionGrouping(() => [
			{ key: "k2", label: "Two", title: "t", sessions: [b, a] },
			{ key: "k1", label: "One", sessions: [], empty: "No open chats" },
		]);
		const g = hostGroups([a, b], "Here")!;
		expect(g.map((x) => x.key)).toEqual(["k2", "k1"]);
		expect(g.map((x) => x.label)).toEqual(["Two", "One"]);
		expect(g[0]!.title).toBe("t");
		expect(g[0]!.sessions.map((x) => x.id)).toEqual(["b", "a"]);
		expect(g[1]!.sessions).toEqual([]);
		expect(g[1]!.empty).toBe("No open chats");
	});

	test("drops sessions that are not in the list, and a session placed twice stays in its first group", () => {
		setSessionGrouping(() => [
			{ key: "x", label: "X", sessions: [a, sess("ghost")] },
			{ key: "y", label: "Y", sessions: [a, b] },
		]);
		const g = hostGroups([a, b], "Here")!;
		expect(g[0]!.sessions.map((x) => x.id)).toEqual(["a"]);
		expect(g[1]!.sessions.map((x) => x.id)).toEqual(["b"]);
	});

	test("puts unplaced sessions in a last group keyed \"\" with the fallback label, and has none when all are placed", () => {
		setSessionGrouping(() => [{ key: "x", label: "X", sessions: [b] }]);
		const g = hostGroups([a, b, c], "Here")!;
		expect(g.map((x) => x.key)).toEqual(["x", ""]);
		expect(g[1]!.label).toBe("Here");
		expect(g[1]!.sessions.map((x) => x.id)).toEqual(["a", "c"]);
		expect(g[1]!.actions).toEqual([]);
		setSessionGrouping(() => [{ key: "x", label: "X", sessions: [a, b, c] }]);
		expect(hostGroups([a, b, c], "Here")!.map((x) => x.key)).toEqual(["x"]);
	});

	test("drops groups with a duplicate, missing or \"\" key, and coerces a non-string label to \"\"", () => {
		setSessionGrouping(
			() =>
				[
					{ key: "x", label: "First", sessions: [a] },
					{ key: "x", label: "Again", sessions: [b] },
					{ key: "", label: "Reserved", sessions: [b] },
					{ label: "No key", sessions: [b] },
					null,
					{ key: "n", label: 5, sessions: [] },
				] as unknown as HostSessionGroup[],
		);
		const g = hostGroups([a, b], "Here")!;
		expect(g.map((x) => x.key)).toEqual(["x", "n", ""]);
		expect(g[0]!.label).toBe("First");
		expect(g[1]!.label).toBe("");
		expect(g[2]!.sessions.map((x) => x.id)).toEqual(["b"]);
	});

	test("drops invalid actions", () => {
		const ok = { id: "new", label: "New chat", onClick: () => {} };
		setSessionGrouping(
			() =>
				[
					{
						key: "x",
						label: "X",
						sessions: [],
						actions: [ok, { label: "no id", onClick: () => {} }, { id: "nl", onClick: () => {} }, { id: "nf", label: "no fn" }, null],
					},
				] as unknown as HostSessionGroup[],
		);
		expect(hostGroups([], "Here")![0]!.actions).toEqual([ok]);
	});

	test("a throwing or non-array function gives undefined and is logged", () => {
		setSessionGrouping(() => {
			throw new Error("boom");
		});
		expect(quiet(() => expect(hostGroups([a], "Here")).toBeUndefined())).toHaveLength(1);
		setSessionGrouping((() => "nope") as unknown as () => HostSessionGroup[]);
		expect(quiet(() => expect(hostGroups([a], "Here")).toBeUndefined())).toHaveLength(1);
	});
});

describe("change notifications", () => {
	test("setSessionGrouping and refreshSessionGrouping call the bound listener", () => {
		let n = 0;
		bindSessionGrouping(() => n++);
		setSessionGrouping(() => []);
		expect(n).toBe(1);
		refreshSessionGrouping();
		expect(n).toBe(2);
		setSessionGrouping(undefined);
		expect(n).toBe(3);
	});
});
