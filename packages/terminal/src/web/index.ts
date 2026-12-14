// The web half of the terminal extension: importing this module registers it with the page (before or after
// "@get-ouroboros/ouroboros-web/page"; the client and extend take handlers in either order). It stays dormant (no header button,
// no shortcut, no Run/Paste buttons on code blocks) until the server says it has the terminal extension enabled with a
// `termAvailable` message, which it sends on every connect.

import { onConnection, onServerMessage, onState } from "@get-ouroboros/ouroboros-client";
import { leaveSettings, setCommandRunner } from "@get-ouroboros/ouroboros-web/extend";
import type { TerminalAvailableMessage, TerminalMessage } from "../protocol.ts";
import { handleTerminalMessage, initTerminal, runInTerminal, syncTerminalCwd, terminalConnected, terminalDisconnected } from "./terminal.ts";

let active = false;
/** The session's directory as of the last state, shown in the panel once it exists. */
let cwd: string | undefined;

onState((state) => {
	cwd = state.cwd;
	if (active) void syncTerminalCwd(state.cwd);
});

onServerMessage<TerminalAvailableMessage>("termAvailable", () => {
	if (active) return;
	active = true;
	initTerminal({ onShow: leaveSettings });
	setCommandRunner((cmd, submit) => void runInTerminal(cmd, submit));
	// The socket opened before this message arrived; its state may have too: attach once the directory is known.
	terminalConnected();
	if (cwd !== undefined) void syncTerminalCwd(cwd);
});

onServerMessage<TerminalMessage>("termData", (m) => active && handleTerminalMessage(m));
onServerMessage<TerminalMessage>("termExit", (m) => active && handleTerminalMessage(m));

onConnection((online) => {
	// A directory from an earlier connection must not stand in for this one's (its state comes after the open).
	cwd = undefined;
	if (!active) return;
	if (online) terminalConnected();
	else terminalDisconnected();
});
