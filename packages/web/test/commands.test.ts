import { afterEach, describe, expect, test } from "bun:test";
import { addCommand, listCommands, onCommandsChange, ownCommandNames, resolveCommand, type ComposerCommand } from "../src/commands.ts";

/** The registered command a word names, through resolveCommand with no built-ins. */
const findCustom = (word: string) => resolveCommand([], word, "builder")?.command as ComposerCommand | undefined;

const removers: (() => void)[] = [];
const add = (cmd: Partial<ComposerCommand> & { name: string }) => {
	const remove = addCommand({ hint: "h", run: () => {}, ...cmd });
	removers.push(remove);
	return remove;
};
afterEach(() => {
	while (removers.length) removers.pop()!();
});

describe("addCommand", () => {
	test("rejects names without a leading slash or with whitespace", () => {
		for (const name of ["deploy", "/", "/de ploy", "/a\tb", ""]) expect(() => addCommand({ name, hint: "", run: () => {} })).toThrow();
		expect(() => addCommand({ name: "/ok", aliases: ["bad"], hint: "", run: () => {} })).toThrow();
		expect(findCustom("/ok")).toBeUndefined();
	});
	test("adding a name again replaces the earlier command; the old remover then does nothing", () => {
		const first = add({ name: "/x", hint: "one" });
		add({ name: "/x", hint: "two" });
		expect(findCustom("/x")?.hint).toBe("two");
		first();
		expect(findCustom("/x")?.hint).toBe("two");
	});
	test("the remover removes the command", () => {
		const remove = add({ name: "/x" });
		remove();
		expect(findCustom("/x")).toBeUndefined();
	});
	test("notifies on add, replace and remove, until unsubscribed", () => {
		let n = 0;
		const off = onCommandsChange(() => n++);
		add({ name: "/x" });
		const remove = add({ name: "/x" });
		remove();
		expect(n).toBe(3);
		off();
		add({ name: "/y" });
		expect(n).toBe(3);
	});
});

describe("resolveCommand", () => {
	const builtins = [{ name: "/clear-all", aliases: ["/ca"] }, { name: "/clear" }, { name: "/open", available: () => false }];
	const resolve = (word: string, role = "builder" as const) => {
		const r = resolveCommand(builtins, word, role);
		return r && `${r.kind}:${r.command.name}:${r.available}`;
	};
	test("finds by alias, preferring a name match", () => {
		add({ name: "/a", aliases: ["/b"] });
		add({ name: "/b" });
		expect(resolve("/b")).toBe("custom:/b:true");
		expect(resolve("/a")).toBe("custom:/a:true");
	});
	test("honours available per role, for custom commands and built-ins", () => {
		add({ name: "/x", aliases: ["/xx"], available: (role) => role === "builder" });
		expect(resolve("/xx")).toBe("custom:/x:true");
		expect(resolve("/x", "reviewer" as never)).toBe("custom:/x:false");
		expect(resolve("/open")).toBe("builtin:/open:false");
		expect(resolve("/nope")).toBeUndefined();
	});
	test("a custom command sharing a built-in's alias also takes the built-in's other words", () => {
		add({ name: "/wipe", aliases: ["/ca"] });
		expect(resolve("/clear-all")).toBe("custom:/wipe:true");
		expect(resolve("/ca")).toBe("custom:/wipe:true");
		expect(resolve("/clear")).toBe("builtin:/clear:true");
	});
	test("ownCommandNames lists the built-ins' words and every registered one", () => {
		add({ name: "/x", aliases: ["/xx"], available: () => false });
		expect([...ownCommandNames([{ name: "/new", aliases: ["/n"] }])].toSorted()).toEqual(["/n", "/new", "/x", "/xx"]);
	});
});

describe("listCommands", () => {
	const builtins = [{ name: "/new" }, { name: "/clear-all", aliases: ["/ca"] }, { name: "/exit", available: () => false }];
	const names = (role = "builder" as const) => listCommands(builtins, role).map((c) => c.name);
	test("lists built-ins, then customs, skipping unavailable ones", () => {
		add({ name: "/deploy" });
		add({ name: "/hidden", available: () => false });
		expect(names()).toEqual(["/new", "/clear-all", "/deploy"]);
	});
	test("a custom command replaces the built-in sharing a name or alias, in its place", () => {
		add({ name: "/ca", hint: "mine" });
		add({ name: "/new", hint: "mine" });
		const list = listCommands(builtins, "builder");
		expect(list.map((c) => c.name)).toEqual(["/new", "/ca"]);
		expect(list.map((c) => "hint" in c && c.hint)).toEqual(["mine", "mine"]);
	});
	test("an unavailable custom command hides the built-in it shadows", () => {
		add({ name: "/new", available: () => false });
		expect(names()).toEqual(["/clear-all"]);
	});
	test("one custom command shadowing two built-ins is listed once", () => {
		add({ name: "/new", aliases: ["/ca"] });
		expect(names()).toEqual(["/new"]);
	});
});
