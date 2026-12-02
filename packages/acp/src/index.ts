// Agy (Google Antigravity) backend for Ouroboros, over the Agent Client Protocol. Register it with the server:
// `createBackend(kind, opts, ACP_BACKENDS)`, and embed its server in a compiled app with
// `writeCompileEntry({ ..., servers: ACP_SERVERS })`.

import type { BackendRegistry } from "@zolbooo/ouroboros-server";
import { AcpBackend } from "./backend.ts";

export { AcpBackend, acpTimings } from "./backend.ts";

/** Backends this package provides, by kind: pass to `createBackend`. */
export const ACP_BACKENDS: BackendRegistry = { agy: (opts) => new AcpBackend(opts) };

/** Servers to embed in a compiled executable (env var -> module), for `writeCompileEntry`'s `servers`. */
export const ACP_SERVERS: Record<string, string> = { OUROBOROS_ACP_SERVER: "@zolbooo/ouroboros-acp/server" };
