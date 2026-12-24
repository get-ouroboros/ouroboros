// The headless Ouroboros browser client: the connection to the server, the message bus, shared state and the pure
// logic behind the views. It has no DOM: a view (such as @get-ouroboros/ouroboros-web) renders what it reports.
//
//   import { configureConnection, connect, onConnection, onNotice, onServerMessage, send } from "@get-ouroboros/ouroboros-client";
//   configureConnection({ host: "localhost:3000", secure: false, token });
//   onConnection((online) => show(online ? "" : "Reconnecting…"));
//   onNotice((text) => toast(text));
//   onServerMessage("sessions", (m) => render(m));
//   connect({ message: (m) => dispatch(m), open: () => {}, close: () => {} });

// Connection
export { bufferedAmount, canConnect, type ConnectionHandlers, type ConnectionOptions, configureConnection, connect, isOnline, onNotice, onSessionSwitch, send, sessionId, switchSession, token, wsUrl } from "./connection.ts";

// Message bus
export { type CustomMessage, dispatchCustom, isPending, notifySessionEvent, notifyState, observeMessage, onConnection, onServerMessage, onSessionEvent, onState, type Reply, request, RequestRejected, sendCustom } from "./bus.ts";

// Store and preferences
export { appName, EFFORTS, hasLoop, KIND_LABEL, loopEnabled, lowerLabel, paneRoles, pref, primaryRole, ROLES, roleLabel, setAppName, setStorage, store, storageKey } from "./store.ts";

// Agent commands
export { AGENT_COMMANDS_MAX, agentCommandRows, dropPendingCommands, isAgentCommand, requestRoleCommands, resetCommands, roleCommands, setRoleCommands, syncCommandKinds } from "./agentCommands.ts";

// Models
export { completeImplementer, implementerModelChoices, implementerModelName } from "./implementerModels.ts";
export { modelEffortLabel, prettyModel } from "./modelName.ts";
export { agyBaseOf, customSpec, effortSliderStops, filterEntries, GROUP_LABEL, groupOf, type ModelEntry, type ModelGroup, modelEntries, readOnlyCanRun, stripEffort } from "./modelSearch.ts";

// Sessions, workspaces and folders
export { armDraft, dropPendingDraft, dropRejectedDraft, takeCreatedDraft } from "./newSessionDraft.ts";
export { closeChoices, closeTarget, dirChoices, openTarget, slashCompletes } from "./openDir.ts";
export { groupSessions, listDirs, relativeTo, type SessionGroup, workspaceLabel } from "./workspaces.ts";
export { markSuggestion, pruneSuggestions, type SuggestionRef, type SuggestionStatus, suggestionStatus } from "./suggestionStatus.ts";
export { stageTab } from "./loopStage.ts";

// Text and time
export { createTaskTitle, taskLine } from "./taskTitle.ts";
export { eventTime, formatDuration } from "./time.ts";
export { badgeLabel, installText, relativeTime, statusText } from "./updateText.ts";
