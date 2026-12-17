// Public API of the core: sessions, the builder/simplifier loop, the agent backends and persistence. The HTTP/WebSocket
// server lives in @get-ouroboros/ouroboros-server; the protocol (types, events and helpers shared with the page) in
// @get-ouroboros/ouroboros-protocol, which this package does not re-export.

// Sessions
export { Session, FINISH_PROMPTS, CONTINUE_TURN_NOTE, formatAnswers, type BackendFactory, type RoleOption, type SessionFork, type SessionOptions } from "./session.ts";
export { SessionManager, type ManagedSession, type Principal, type ManagerEvent, type SessionBuilder } from "./sessions.ts";
export { resolveWorkspace } from "./workspace.ts";
export {
	runLoop,
	isNoSuggestions,
	HANDOVER_NOTE,
	CONTINUE_NOTE,
	type LoopOptions,
	type LoopResume,
	type LoopStep,
	type LoopSummary,
	type StopReason,
} from "./loop.ts";

// Backends
export { createBackend, parseModelSpec, type BackendConstructor, type BackendRegistry } from "./backends/index.ts";
export { ClaudeBackend, taskNoteFor, type ClaudeBackendOptions } from "./backends/claude.ts";
export { toolUseIdOf } from "./backends/tool-callers.ts";
export { isReadOnlyCommand, readOnlyCommandPolicy } from "./backends/read-only.ts";
export { agyToolJson, agyToolOutput, toolInput, toolOutput } from "./backends/tool-detail.ts";
export { isModelUnavailable } from "./backends/fallback.ts";
export { sandboxAvailable } from "./backends/sandbox.ts";
export { FEEDBACK_TOOL, FEEDBACK_LIST_TOOL, FEEDBACK_SERVER, FEEDBACK_NOTE, FEEDBACK_LIST_NOTE } from "./backends/feedback-tool.ts";
export { SUGGEST_TOOL, SUGGEST_SERVER, SUGGEST_NOTES } from "./backends/suggest-tool.ts";
export { NOTIFY_TOOL, NOTIFY_SERVER, NOTIFY_NOTE } from "./backends/notify-tool.ts";
export { WAIT_TOOL, WAIT_SERVER, WAIT_NOTE, MESSAGE_TOOL, MESSAGE_NOTE } from "./backends/wait-tool.ts";
export { type ApiUsage } from "./api-usage.ts";
export { generateTitle, cleanTitle, TITLE_PROMPT, type TitleOptions } from "./title.ts";

// Persistence and stores
export {
	SessionStore,
	saveWorkspace,
	loadWorkspace,
	listResumable,
	type ResumableEntry,
	loadSaved,
	loadHistory,
	pruneSessions,
	newSessionId,
	resumeHint,
	isValidId,
	sessionsDir,
	appHome,
	envPrefix,
	type SavedHistory,
	type SavedRole,
	type SavedRoles,
	type SavedSession,
	type SavedWorkspace,
	WorkspacePrefsStore,
	trackChoices,
	workspacePrefsPath,
	type WorkspacePrefs,
} from "./persist.ts";
export { ImageStore } from "./image-store.ts";
export { findEventImage, replayEvent, replayEvents } from "./replay-images.ts";
export { SettingsStore, DEFAULT_SETTINGS, settingsPath, parseSettings, parseNtfyUrl, parseNtfyToken } from "./settings.ts";
export { FeedbackStore, feedbackPath, parseFeedbackInput } from "./feedback.ts";

// Compiled binary
export { compiled, claudeExecutable, type CompiledAssets } from "./compiled.ts";
