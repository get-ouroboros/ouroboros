// The messages the server sends to the page (server -> client), the counterpart of `ClientMessage` in types.ts.
// Pure types: the page's connection, store and views all read the same union.

import type { BtwEvent, SessionEvent } from "./events.ts";
import type { AgentCommand, BackendKind, DirListing, FeedbackEntry, HostLink, ModelInfo, NtfyTestedMessage, Role, SessionSummary, Settings, UpdateStatus, WakeLockStatus } from "./types.ts";

/** The Settings page's data: the global settings and, while a wake lock applies, its status. */
export interface SettingsMessage {
	type: "settings";
	settings: Settings;
	status?: WakeLockStatus;
}

/** The server's update status (the Updates section of the Settings page). */
export interface UpdateMessage {
	type: "update";
	status: UpdateStatus;
}

/** What agents filed about the harness, newest first; `path` is the file they are kept in, when there is one. */
export interface FeedbackMessage {
	type: "feedback";
	entries: FeedbackEntry[];
	path?: string;
}

/** Server -> client messages: session events plus the connection-only ones. */
export type ServerMessage =
	| SessionEvent
	| BtwEvent
	| { type: "replay"; events: SessionEvent[]; sessionId: string; btw?: BtwEvent[] }
	| { type: "version"; version: string; boot?: string }
	| { type: "links"; links: HostLink[] }
	/** The host's own per-file limit for non-image attachments (`maxFileBytes` in startServer), sent on connect; it wins over
	 *  the `maxUploadMB` setting. "unlimited" stands for Infinity, which JSON can't carry. Not sent without the option. */
	| { type: "uploadLimit"; maxFileBytes: number | "unlimited" }
	| { type: "models"; models: Partial<Record<BackendKind, ModelInfo[]>> }
	| { type: "commands"; role: Role; commands: AgentCommand[] }
	| { type: "rejected"; message: string; id?: string }
	/** The page on disk was rebuilt after this server started: the server may not know what the page sends. */
	| { type: "outdated" }
	/** hosted: set when the server runs with `hosted: true`, so the page hides host details such as the working directory. */
	| { type: "sessions"; sessions: SessionSummary[]; root?: string; folders?: string[]; hosted?: true }
	| ({ type: "dirs"; id?: string } & DirListing)
	| { type: "sessionCreated"; id: string; note?: string }
	| { type: "remoteEnabled"; url?: string; error?: string; id?: string }
	| { type: "remoteDisabled"; error?: string; id?: string }
	| { type: "restarted"; error?: string; id?: string }
	/** Sent on connect when the server handles /restart (ServerOptions.onRestart), and again whenever `available` or
	 *  `version` changes; boot is the process's id. `available`: whether to offer /restart now (an older server omits it:
	 *  treat as true). `version`: the downloaded update a restart switches to. */
	| { type: "restartable"; boot: string; available?: boolean; version?: string }
	/** Remote control state: url while `tailscale serve` serves the page, absent once it stops. `stopped` is set (url
	 *  absent) when the proxy exited without being asked to, so the page can offer a restart. */
	| { type: "remote"; url: string; stopped?: never }
	| { type: "remote"; url?: never; stopped?: true }
	| SettingsMessage
	| UpdateMessage
	| FeedbackMessage
	| NtfyTestedMessage;
