// Composer slash commands a fork defines with addCommand (see extend.ts). Kept free of DOM and pane code so the registry logic
// (validation, shadowing a built-in, availability) is unit-testable; panes.ts wires it into the menu, highlight and submit.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import type { Taken } from "./attachments.ts";

/** What a command's `run` can use. */
export interface CommandContext {
	/** The pane's role. */
	role: Role;
	/** The whole text typed, trimmed. */
	text: string;
	/** The word typed: the command's name or one of its aliases. */
	command: string;
	/** The trimmed text after the command word; empty when there is none. */
	args: string;
	/** How many images and files are attached to the composer right now. */
	attachmentCount: number;
	/** Removes the attached images and files from the composer and returns them (read as base64). Later calls return the same. */
	takeAttachments(): Promise<Taken>;
	/** Sends `text` as an ordinary message through the composer's usual routing (a steer during a turn, a loop task with Loop on),
	 *  with the attachments if `takeAttachments` was called. The text is not parsed as a command. Returns false, puts the typed
	 *  text back and says so when nothing can be sent now (offline, say). */
	send(text: string): boolean;
	/** Puts text (default: what was typed) back in the composer, unless something is already typed there. */
	restore(text?: string): void;
}

/** A composer command defined by a fork. */
export interface ComposerCommand {
	/** "/deploy": starts with "/" and has no whitespace. */
	name: string;
	/** Shorter names that run the same command; the menu lists them in brackets after the name and matches them too. */
	aliases?: string[];
	/** Shown beside the name in the menu. */
	hint: string;
	/** Picking it from the menu leaves a trailing space, ready for an argument. */
	arg?: boolean;
	/** Offers the argument choices for what is typed so far (lowercased; `raw` as typed); one that has to fetch them returns
	 *  what it has and calls `refresh` once they arrive. */
	complete?: (role: Role, typed: string, raw: string, refresh: () => void) => { name: string; hint: string }[];
	/** `complete` also gets a second word. */
	twoWords?: boolean;
	/** The current setting, shown after the hint. */
	status?: () => string | undefined;
	/** False hides the command for that role: it is not offered, not highlighted, and typing it sends an ordinary message. */
	available?: (role: Role) => boolean;
	/** Runs when the text starts with the command. Return (or resolve) false to send the text as an ordinary message instead. A
	 *  throw or rejection restores the text and shows the error. */
	run(ctx: CommandContext): void | boolean | Promise<void | boolean>;
}

const commands = new Map<string, ComposerCommand>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((fn) => fn());

/** The name and aliases of a command. */
export const commandWords = (cmd: { name: string; aliases?: string[] }): string[] => [cmd.name, ...(cmd.aliases ?? [])];

const validWord = (w: unknown): w is string => typeof w === "string" && /^\/\S+$/.test(w);

/**
 * Registers a composer command. Throws when the name or an alias is not "/" followed by non-space characters. Adding a name
 * that is already registered replaces the earlier command. Returns a function that removes it (a no-op once replaced or removed).
 */
export function addCommand(cmd: ComposerCommand): () => void {
	for (const w of commandWords(cmd)) if (!validWord(w)) throw new Error(`Invalid command name ${JSON.stringify(w)}: it must start with "/" and contain no whitespace.`);
	commands.delete(cmd.name);
	commands.set(cmd.name, cmd);
	changed();
	return () => {
		if (commands.get(cmd.name) !== cmd) return;
		commands.delete(cmd.name);
		changed();
	};
}

/** Calls `fn` when a command is added, replaced or removed; returns the unsubscribe function. */
export function onCommandsChange(fn: () => void): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}

/** A built-in command as the registry sees it. */
type Builtin = { name: string; aliases?: string[]; available?: (role: Role) => boolean };

/** The registered command a typed word names (by name, else by alias), whether or not it is available. */
function findCustom(word: string): ComposerCommand | undefined {
	let byAlias: ComposerCommand | undefined;
	for (const cmd of commands.values()) {
		if (cmd.name === word) return cmd;
		if (!byAlias && cmd.aliases?.includes(word)) byAlias = cmd;
	}
	return byAlias;
}

/** What a typed word names for a role. */
export type ResolvedCommand<B extends Builtin> = { kind: "custom"; command: ComposerCommand; available: boolean } | { kind: "builtin"; command: B; available: boolean };

/**
 * The command a typed word names for the role, as listCommands lists them: a registered one it names, else one that replaces
 * the built-in it names (a custom "/ca" replaces "/clear-all", so it also takes "/clear-all"), else that built-in; undefined
 * when it names none. `available` is false when that command is unavailable for the role.
 */
export function resolveCommand<B extends Builtin>(builtins: readonly B[], word: string, role: Role): ResolvedCommand<B> | undefined {
	const builtin = builtins.find((b) => commandWords(b).includes(word));
	const custom = findCustom(word) ?? (builtin && commandWords(builtin).map(findCustom).find((c) => c));
	if (custom) return { kind: "custom", command: custom, available: !custom.available || custom.available(role) };
	if (builtin) return { kind: "builtin", command: builtin, available: !builtin.available || builtin.available(role) };
	return undefined;
}

/** The built-ins' names and aliases and every registered one, available or not: an agent command of the same name is not offered. */
export function ownCommandNames(builtins: readonly Builtin[]): ReadonlySet<string> {
	return new Set([...builtins.flatMap(commandWords), ...[...commands.values()].flatMap(commandWords)]);
}

/**
 * The commands the menu lists for a role: `builtins` in order with each one replaced, in its place, by the custom command that
 * shares a name or alias with it; the other custom commands follow. Unavailable ones are left out, and a custom command that
 * shadows a built-in hides it even when it is unavailable itself.
 */
export function listCommands<B extends Builtin>(builtins: readonly B[], role: Role): (B | ComposerCommand)[] {
	const out: (B | ComposerCommand)[] = [];
	const used = new Set<ComposerCommand>();
	for (const b of builtins) {
		const custom = commandWords(b).map(findCustom).find((c) => c);
		const cmd = custom ?? b;
		if (custom) {
			if (used.has(custom)) continue;
			used.add(custom);
		}
		if (!cmd.available || cmd.available(role)) out.push(cmd);
	}
	for (const cmd of commands.values()) if (!used.has(cmd) && (!cmd.available || cmd.available(role))) out.push(cmd);
	return out;
}
