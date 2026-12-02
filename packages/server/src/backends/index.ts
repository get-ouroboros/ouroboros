import type { Backend, BackendKind, BackendOptions } from "@zolbooo/ouroboros-protocol/types";
import { AcpBackend } from "./acp.ts";
import { ClaudeBackend, type ClaudeBackendOptions } from "./claude.ts";

/** "agy:gemini-4-neon-medium" -> agy backend; "claude:..." or a bare id -> Claude Agent SDK
 *  (bare gemini-* ids go to agy). */
export function parseModelSpec(spec: string): { kind: BackendKind; model: string } {
	const m = /^(claude|agy):(.+)$/.exec(spec);
	if (m) return { kind: m[1] as BackendKind, model: m[2]! };
	return { kind: spec.startsWith("gemini-") ? "agy" : "claude", model: spec };
}

/** Creates a backend. `opts` may carry Claude-only extras (see {@link ClaudeBackendOptions}); agy ignores them. */
export function createBackend(kind: BackendKind, opts: BackendOptions | ClaudeBackendOptions): Backend {
	return kind === "agy" ? new AcpBackend(opts) : new ClaudeBackend(opts);
}
