import { afterEach, describe, expect, test } from "bun:test";
import { store } from "@get-ouroboros/ouroboros-client";
import { addCommand, listCommands, resolveCommand } from "../src/commands.ts";
import { parseRemoteCommand, remoteControlAvailable } from "../src/remoteCommand.ts";

// The /rc entry as panes.ts declares it, for the registry.
const RC = { name: "/remote-control", aliases: ["/rc"], hint: "", available: remoteControlAvailable };

afterEach(() => {
	store.hosted = undefined;
});

describe("remoteControlAvailable", () => {
	test("only on a server known not to be hosted", () => {
		store.hosted = false;
		expect(remoteControlAvailable()).toBe(true);
		store.hosted = true;
		expect(remoteControlAvailable()).toBe(false);
		store.hosted = undefined;
		expect(remoteControlAvailable()).toBe(false);
	});
	test("a hosted server neither lists /rc nor resolves it as available", () => {
		store.hosted = true;
		expect(listCommands([RC], "builder")).toEqual([]);
		expect(resolveCommand([RC], "/rc", "builder")?.available).toBe(false);
		expect(resolveCommand([RC], "/remote-control", "builder")?.available).toBe(false);
		store.hosted = false;
		expect(listCommands([RC], "builder")).toEqual([RC]);
		expect(resolveCommand([RC], "/rc", "builder")).toEqual({ kind: "builtin", command: RC, available: true });
	});
});

describe("parseRemoteCommand", () => {
	test("reads the argument after /rc or /remote-control", () => {
		expect(parseRemoteCommand("/rc")).toEqual({ arg: "" });
		expect(parseRemoteCommand("/rc OFF ")).toEqual({ arg: "off" });
		expect(parseRemoteCommand("/remote-control on")).toEqual({ arg: "on" });
		expect(parseRemoteCommand("/rc maybe")).toEqual({ arg: "maybe" });
		expect(parseRemoteCommand("/rcx")).toBeUndefined();
		expect(parseRemoteCommand("hi /rc")).toBeUndefined();
	});
	test("matches the command word case-sensitively, as resolveCommand does", () => {
		for (const text of ["/RC", "/Rc off", "/Remote-Control", "/REMOTE-CONTROL off"]) {
			expect(parseRemoteCommand(text)).toBeUndefined();
			expect(resolveCommand([RC], text.split(/\s/, 1)[0]!, "builder")).toBeUndefined();
		}
	});
	test("every casing that reaches the built-in also reaches a command shadowing it", () => {
		store.hosted = false;
		const shadow = { name: "/remote-control", aliases: ["/rc"], hint: "", available: () => false, run: () => false };
		const remove = addCommand(shadow);
		try {
			for (const text of ["/rc", "/rc off", "/remote-control", "/RC", "/Remote-Control off"]) {
				if (!parseRemoteCommand(text)) continue;
				expect(resolveCommand([RC], text.split(/\s/, 1)[0]!, "builder")).toEqual({ kind: "custom", command: shadow, available: false });
			}
		} finally {
			remove();
		}
	});
});
