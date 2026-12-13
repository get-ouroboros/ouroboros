// The agent's own slash commands (skills) in the composer's command menu.

import type { AgentCommand, BackendKind, Role, SessionState } from "@get-ouroboros/ouroboros-protocol";

/** A role's commands: asked for and awaited, or received. `kind`: the backend kind they belong to (once known). */
type Entry = { status: "loading"; kind?: BackendKind } | { status: "loaded"; kind?: BackendKind; commands: AgentCommand[] };
const entries: Partial<Record<Role, Entry>> = {};

/** Forgets every role's commands (the page switched sessions). */
export function resetCommands() {
	for (const role of Object.keys(entries) as Role[]) delete entries[role];
}

/** Forgets the requests still waiting (the socket dropped, so their replies are lost); received commands stay. */
export function dropPendingCommands() {
	for (const [role, e] of Object.entries(entries) as [Role, Entry][]) if (e.status === "loading") delete entries[role];
}

/** Forgets the commands of roles whose backend kind differs from the one they came from; returns those roles. */
export function syncCommandKinds(state: Pick<SessionState, "roles">): Role[] {
	const changed: Role[] = [];
	for (const [role, e] of Object.entries(entries) as [Role, Entry][]) {
		const kind = state.roles[role]?.kind;
		if (e.kind && kind && e.kind !== kind) {
			delete entries[role];
			changed.push(role);
		} else if (!e.kind && kind) e.kind = kind;
	}
	return changed;
}

/** Whether to ask the server for the role's commands now; true at most once until they are forgotten (marks them awaited). */
export function requestRoleCommands(role: Role, kind: BackendKind | undefined): boolean {
	if (entries[role]) return false;
	entries[role] = { status: "loading", kind };
	return true;
}

/** Stores the server's reply; ignored when the role's commands were forgotten meanwhile. */
export function setRoleCommands(role: Role, commands: AgentCommand[]) {
	const e = entries[role];
	if (e) entries[role] = { status: "loaded", kind: e.kind, commands };
}

/** The role's commands received so far. */
export function roleCommands(role: Role): readonly AgentCommand[] {
	const e = entries[role];
	return e?.status === "loaded" ? e.commands : [];
}

/** Most agent commands one menu lists; typing narrows the rest. */
export const AGENT_COMMANDS_MAX = 40;

/** Menu rows for the agent commands whose "/name" starts with `typed` (e.g. "/si"), skipping `reserved` names (the app's own
 *  commands and aliases). A row's value is what picking it types: the name, plus a space when it takes an argument. */
export function agentCommandRows(commands: readonly AgentCommand[], typed: string, reserved: ReadonlySet<string>): { name: string; hint: string; value: string }[] {
	return commands
		.filter((c) => !reserved.has(`/${c.name}`) && `/${c.name}`.startsWith(typed))
		.slice(0, AGENT_COMMANDS_MAX)
		.map((c) => ({ name: `/${c.name}`, hint: c.argumentHint ? `${c.description} (${c.argumentHint})` : c.description, value: c.argumentHint ? `/${c.name} ` : `/${c.name}` }));
}

/** Whether `word` (e.g. "/simplify") names one of `commands` that isn't `reserved`. */
export function isAgentCommand(commands: readonly AgentCommand[], word: string, reserved: ReadonlySet<string>): boolean {
	return !reserved.has(word) && commands.some((c) => `/${c.name}` === word);
}
