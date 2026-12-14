import { expect, test } from "bun:test";
import { ClaudeBackend, type ClaudeBackendOptions } from "../src/backends/claude.ts";

const LIMITS = { rate_limits: { five_hour: { utilization: 54, resets_at: null }, model_scoped: [{ display_name: "Fable", utilization: 63, resets_at: null }] } };

/** A backend whose idle query is a stub that records the order of its calls. */
class Stubbed extends ClaudeBackend {
	calls: string[] = [];
	constructor(opts: ClaudeBackendOptions, private models: () => Promise<{ value: string; resolvedModel?: string }[]>) {
		super(opts);
	}
	protected override idleQuery() {
		const stub = {
			supportedModels: () => (this.calls.push("supportedModels"), this.models()),
			usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => (this.calls.push("usage"), LIMITS),
			close: () => {},
		};
		return stub as unknown as ReturnType<ClaudeBackend["idleQuery"]>;
	}
}

const backend = (model: string, models: () => Promise<{ value: string; resolvedModel?: string }[]>) => new Stubbed({ role: "builder", cwd: import.meta.dir, model, readOnly: false }, models);

test("an alias resolving to Mythos counts against Fable's limit", async () => {
	const b = backend("default", async () => [{ value: "default", resolvedModel: "claude-mythos-5-2" }]);
	const u = (await b.usage())!;
	expect(u.groups!.find((g) => g.name === "Fable")!.current).toBe(true);
	// The usage request goes out before awaiting the initialize reply, or the CLI's ended stdin drops it.
	expect(b.calls).toEqual(["usage", "supportedModels"]);
});

test("limits still come back when the model list is unavailable", async () => {
	for (const models of [async () => [], () => Promise.reject(new Error("no init"))]) {
		const u = (await backend("claude-fable-5-2", models).usage())!;
		expect(u.windows).toHaveLength(1);
		expect(u.groups!.find((g) => g.name === "Fable")!.current).toBe(true);
	}
});
