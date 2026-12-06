import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/persist.ts";
import { result, Scripted } from "./scripted-query.ts";

const total = (usd: number, session = "s") => ({ ...result, total_cost_usd: usd, session_id: session });
const failed = (usd: number, error: string, session = "s") => ({ ...result, subtype: "error_during_execution", is_error: true, errors: [error], total_cost_usd: usd, session_id: session });

test("a resumed session's first turn is charged from the saved baseline", async () => {
	const seen: number[] = [];
	const b = new Scripted({ resumeSessionId: "s", resumeCostUsd: 1.5, onSessionCost: (u) => seen.push(u) }, [[total(1.7)], [total(2)]]);
	expect((await b.send("a", () => {})).costUsd).toBeCloseTo(0.2);
	expect((await b.send("b", () => {})).costUsd).toBeCloseTo(0.3);
	expect(seen).toEqual([1.7, 2]);
});

test("a resumed session without a baseline reports an unknown first cost, then correct deltas", async () => {
	const b = new Scripted({ resumeSessionId: "s" }, [[total(1.7)], [total(2)]]);
	expect((await b.send("a", () => {})).costUsd).toBeUndefined();
	expect((await b.send("b", () => {})).costUsd).toBeCloseTo(0.3);
});

test("a new session starts from zero", async () => {
	const b = new Scripted({ resumeCostUsd: 5 }, [[total(0.4)]]);
	expect((await b.send("a", () => {})).costUsd).toBeCloseTo(0.4);
});

test("a zeroed error result leaves the baseline alone", async () => {
	const seen: number[] = [];
	const b = new Scripted({ resumeSessionId: "s", resumeCostUsd: 1.5, onSessionCost: (u) => seen.push(u) }, [[failed(0, "boom")], [total(1.8)]]);
	await expect(b.send("a", () => {})).rejects.toThrow(/boom/);
	expect((await b.send("b", () => {})).costUsd).toBeCloseTo(0.3);
	expect(seen).toEqual([1.8]);
});

test("a zeroed error result keeps an unknown baseline unknown", async () => {
	const b = new Scripted({ resumeSessionId: "s" }, [[failed(0, "boom")], [total(1.8)], [total(2)]]);
	await expect(b.send("a", () => {})).rejects.toThrow(/boom/);
	expect((await b.send("b", () => {})).costUsd).toBeUndefined();
	expect((await b.send("c", () => {})).costUsd).toBeCloseTo(0.2);
});

test("a turn that lands in a different session than the one resumed has an unknown cost", async () => {
	const b = new Scripted({ resumeSessionId: "s", resumeCostUsd: 1.5 }, [[total(0.4, "s2")], [total(0.5, "s2")]]);
	expect((await b.send("a", () => {})).costUsd).toBeUndefined();
	expect((await b.send("b", () => {})).costUsd).toBeCloseTo(0.1);
});

test("a fallback retry restores the turn's session and its total", async () => {
	const seen: [string, number | string | undefined][] = [];
	const b = new Scripted(
		{ resumeSessionId: "s", resumeCostUsd: 1.5, fallbackModels: ["claude-sonnet-5-5"], onSessionId: (id) => seen.push(["id", id]), onSessionCost: (u) => seen.push(["cost", u]) },
		[[failed(9, "model claude-opus-5-5 is not available for your organization", "s2")], [total(1.8)]],
	);
	const r = await b.send("a", () => {});
	expect(r.costUsd).toBeCloseTo(0.3);
	expect(seen).toEqual([["id", "s2"], ["cost", 9], ["id", "s"], ["cost", 1.5], ["cost", 1.8]]);
});

test("a fallback retry saves the turn's total again even when the failed attempt reported the same one", async () => {
	const seen: [string, number | string | undefined][] = [];
	const b = new Scripted(
		{ resumeSessionId: "s", resumeCostUsd: 1.5, fallbackModels: ["claude-sonnet-5-5"], onSessionId: (id) => seen.push(["id", id]), onSessionCost: (u) => seen.push(["cost", u]) },
		[[failed(1.5, "model claude-opus-5-5 is not available for your organization", "s2")], [total(1.8)]],
	);
	expect((await b.send("a", () => {})).costUsd).toBeCloseTo(0.3);
	expect(seen).toEqual([["id", "s2"], ["cost", 1.5], ["id", "s"], ["cost", 1.5], ["cost", 1.8]]);
});

test("the store persists a role's cost and clears it with its session id", () => {
	const dir = mkdtempSync(join(tmpdir(), "cost-"));
	try {
		const store = new SessionStore({ id: "x", cwd: dir, roles: { builder: { spec: "claude:m", sessionId: "s1" }, simplifier: { spec: "claude:m", sessionId: "t" } } }, dir);
		store.setSessionCost("builder", 1.7);
		const saved = () => JSON.parse(require("node:fs").readFileSync(join(dir, "x.json"), "utf8")).roles.builder;
		expect(saved().costUsd).toBe(1.7);
		store.setSessionId("builder", "s2");
		expect(saved().costUsd).toBeUndefined();
		store.setSessionCost("builder", 2);
		store.update({ builder: { spec: "agy:m" } });
		expect(saved().costUsd).toBeUndefined();
		store.setSessionCost("builder", 3); // no session: ignored
		expect(saved().costUsd).toBeUndefined();
		// A bare model id is the same backend kind as its normalised spec: the session and its cost stay.
		store.update({ simplifier: { spec: "claude-opus-5-5" } });
		store.setSessionCost("simplifier", 4);
		store.update({ simplifier: { spec: "claude:claude-opus-5-5" } });
		const simplifier = JSON.parse(require("node:fs").readFileSync(join(dir, "x.json"), "utf8")).roles.simplifier;
		expect(simplifier).toMatchObject({ sessionId: "t", costUsd: 4 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
