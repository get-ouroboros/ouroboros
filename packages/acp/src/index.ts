// Agy (Google Antigravity) backend for Ouroboros, over the Agent Client Protocol. Register it with the server:
// `createBackend(kind, opts, ACP_BACKENDS)`. It needs the `agy` CLI (1.5.5+) on PATH.

import type { BackendRegistry } from "@get-ouroboros/ouroboros-core";
import { AcpBackend } from "./backend.ts";

export { AcpBackend, acpTimings } from "./backend.ts";
export type { AcpBackendOptions, McpServer } from "./backend.ts";

/** Backends this package provides, by kind: pass to `createBackend`. */
export const ACP_BACKENDS: BackendRegistry = { agy: (opts) => new AcpBackend(opts) };
