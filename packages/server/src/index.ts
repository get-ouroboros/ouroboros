// Public API of the server: the local HTTP/WebSocket server, its extension points, and host utilities (wake lock,
// updater, Tailscale remote control, QR codes, the compile entry). The domain (sessions, loop, backends, persistence)
// is in @get-ouroboros/ouroboros-core and the protocol in @get-ouroboros/ouroboros-protocol; neither is re-exported.

export { startServer, randomLocalhost, isServerAddress, isValidPort, type ServerAddress, MAX_MESSAGE_BYTES, type CustomMessage, type ServerOptions, type MessageContext, type ServerExtension, type ExtensionHost, type ExtensionHandlers, type ExtensionClient, type CspDirectives, formatCsp } from "./server.ts";
export { WakeLock, type WakeLockDeps, type WakeLockSettings } from "./wakelock.ts";
export { Updater, type UpdaterOptions, type GitRunner } from "./update.ts";
export { runUpdateCommand, type UpdateCommandOptions, type UpdateCommandOutput } from "./update-command.ts";
export { RemoteControl, findTailnet, TailscaleError, type RemoteControlOptions, type RemoteControlEvent, type Tailnet, type TailnetProxy } from "./tailscale.ts";
export { qrCode, type QrStream } from "./qr.ts";
export { writeCompileEntry, compileEntrySource, type CompileEntryOptions } from "./compile-entry.ts";
