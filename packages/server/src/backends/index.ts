import type { Backend, BackendKind, BackendOptions } from "@get-ouroboros/ouroboros-protocol/types";
import { ClaudeBackend, type ClaudeBackendOptions } from "./claude.ts";

/** Makes a backend of one kind. `opts` may carry Claude-only extras (see {@link ClaudeBackendOptions}). */
export type BackendConstructor = (opts: BackendOptions | ClaudeBackendOptions) => Backend;
/** Backends by kind, beyond the built-in Claude one; e.g. `ACP_BACKENDS` from @get-ouroboros/ouroboros-acp for agy. */
export type BackendRegistry = Partial<Record<BackendKind, BackendConstructor>>;

/** "agy:gemini-4-neon-medium" -> agy backend; "opencode:<provider>/<model>" -> agy backend over OpenCode; "claude:..." or a bare id -> Claude Agent SDK
 *  (bare gemini-* ids go to agy). */
export function parseModelSpec(spec: string): { kind: BackendKind; model: string } {
	const m = /^(claude|agy):(.+)$/.exec(spec);
	if (m) return { kind: m[1] as BackendKind, model: m[2]! };
	// "opencode:google-ai-plan/gemini-4-neon-high": the agy backend running the model under `opencode acp`.
	if (/^opencode:.+/.test(spec)) return { kind: "agy", model: spec };
	return { kind: spec.startsWith("gemini-") ? "agy" : "claude", model: spec };
}

/**
 * Creates a backend: from `backends` when it has the kind, else Claude's built-in one for "claude". Other kinds
 * (agy) need a registered backend, such as @get-ouroboros/ouroboros-acp's `ACP_BACKENDS`.
 */
export function createBackend(kind: BackendKind, opts: BackendOptions | ClaudeBackendOptions, backends: BackendRegistry = {}): Backend {
	const make = backends[kind];
	if (make) return make(opts);
	if (kind === "claude") return new ClaudeBackend(opts);
	throw new Error(`${kind}: no backend registered for this kind${kind === "agy" ? " (add @get-ouroboros/ouroboros-acp)" : ""}`);
}
