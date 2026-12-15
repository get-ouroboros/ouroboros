// The /remote-control (/rc) composer command: when the page offers it, and how a typed line parses.

import { store } from "@get-ouroboros/ouroboros-client";

/** Whether the page offers /rc: only on a server known not to be hosted (a hosted one refuses enableRemote/disableRemote). */
export const remoteControlAvailable = (): boolean => store.hosted === false;

/**
 * The /rc argument a typed line gives ("", "on", "off" or anything else, trimmed and lowercased), or undefined when the line is
 * not /rc. The command word matches case-sensitively, as resolveCommand does, so a command registered with the same name or
 * alias covers every way of typing it.
 */
export function parseRemoteCommand(text: string): { arg: string } | undefined {
	const m = /^\/(?:rc|remote-control)(?:\s+([\s\S]*))?$/.exec(text);
	return m ? { arg: (m[1] ?? "").trim().toLowerCase() } : undefined;
}
