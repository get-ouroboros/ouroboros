import { expect, test } from "bun:test";
import { CliError, parseCli } from "../src/cli.ts";

const cfgFor = (argv: string[]) => parseCli(argv, () => { throw new Error("no"); });

test("update and update --check parse to the update command", () => {
	expect(cfgFor(["update"]).update).toEqual({ check: false });
	expect(cfgFor(["update", "--check"]).update).toEqual({ check: true });
	expect(cfgFor(["--check", "update"]).update).toEqual({ check: true });
	expect(cfgFor(["update", "--help"]).help).toBe(true);
	expect(cfgFor(["update", "--version"]).version).toBe(true);
});

test("`-- update foo` is a task, `update foo` is an error, --check alone is an error", () => {
	const cfg = cfgFor(["--", "update", "foo"]);
	expect(cfg.update).toBeUndefined();
	expect(cfg.task).toBe("update foo");
	expect(() => cfgFor(["update", "foo"])).toThrow(CliError);
	expect(() => cfgFor(["--check"])).toThrow("--check is only valid with `ouroboros update`");
	expect(() => cfgFor(["--check", "do a thing"])).toThrow(CliError);
});

test("update rejects the options of a launch, before or after the command", () => {
	expect(() => cfgFor(["update", "--port", "5000"])).toThrow("--port is not valid with `ouroboros update`");
	expect(() => cfgFor(["--yolo", "update"])).toThrow("--yolo is not valid with `ouroboros update`");
	expect(() => cfgFor(["update", "--check", "--cwd", "/tmp"])).toThrow(CliError);
});
