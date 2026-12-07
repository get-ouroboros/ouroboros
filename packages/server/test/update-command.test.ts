import { expect, test } from "bun:test";
import { runUpdateCommand } from "../src/update-command.ts";
import type { Updater } from "../src/update.ts";

type Status = ReturnType<Updater["get"]>;

const fake = (status: Partial<Status>, after?: Partial<Status>, progress: Status["installing"][] = []) => {
	let s: Status = { current: "0.1.1", mode: "binary", ...status };
	const subs = new Set<(s: Status) => void>();
	const updater: Pick<Updater, "check" | "get" | "install" | "subscribe"> & { installed: number } = {
		installed: 0,
		check: async () => {},
		get: () => s,
		subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
		install: async () => {
			updater.installed++;
			for (const installing of progress) {
				s = { ...s, installing };
				for (const fn of subs) fn(s);
			}
			s = { ...s, ...after };
		},
	};
	return updater;
};

const run = async (opts: { check: boolean }, updater: Pick<Updater, "check" | "get" | "install" | "subscribe">, isTTY = false) => {
	const out: string[] = [];
	const errs: string[] = [];
	const code = await runUpdateCommand(updater, { ...opts, name: "ouroboros", isTTY, out: { info: (l) => out.push(l), error: (m) => errs.push(m), progress: (l) => out.push(`\r${l}`) } });
	return { code, out, errs };
};

test("up to date exits 0", async () => {
	const r = await run({ check: false }, fake({}));
	expect(r).toEqual({ code: 0, out: ["ouroboros v0.1.1 is up to date."], errs: [] });
});

test("an installable release is installed, with phase lines on a non-TTY", async () => {
	const u = fake({ available: { version: "0.2.0", installable: true } }, {}, [{ phase: "downloading", received: 1e6, total: 2e6 }, { phase: "downloading", received: 2e6, total: 2e6 }, { phase: "verifying" }, { phase: "restarting" }]);
	const r = await run({ check: false }, u);
	expect(u.installed).toBe(1);
	expect(r.code).toBe(0);
	expect(r.out).toEqual(["Updating v0.1.1 to v0.2.0…", "Downloading…", "Verifying and installing…", "Updated to v0.2.0. Restart any running ouroboros to use it."]);
});

test("on a TTY the download rewrites one line", async () => {
	const u = fake({ available: { version: "0.2.0", installable: true } }, {}, [{ phase: "downloading", received: 1e6, total: 2e6 }, { phase: "verifying" }]);
	const r = await run({ check: false }, u, true);
	expect(r.out.some((l) => l.startsWith("\r") && l.includes("1.0 / 2.0 MB (50%)"))).toBe(true);
	expect(r.code).toBe(0);
});

test("a release that can't be installed prints the hint and exits 1", async () => {
	const u = fake({ available: { version: "0.2.0", installable: false, hint: "Can't write to /usr/bin" } });
	const r = await run({ check: false }, u);
	expect(u.installed).toBe(0);
	expect(r.code).toBe(1);
	expect(r.out.join("\n")).toContain("v0.2.0");
	expect(r.out).toContain("Can't write to /usr/bin");
});

test("check and install errors exit 1", async () => {
	const c = await run({ check: false }, fake({ error: "Couldn't check for updates: offline" }));
	expect(c).toEqual({ code: 1, out: [], errs: ["Couldn't check for updates: offline"] });
	const i = await run({ check: false }, fake({ available: { version: "0.2.0", installable: true } }, { error: "Update failed: stalled" }));
	expect(i.code).toBe(1);
	expect(i.errs).toEqual(["Update failed: stalled"]);
	const bad = fake({ available: { version: "0.2.0", installable: true } });
	bad.install = async () => { throw new Error("already installing"); };
	expect((await run({ check: false }, bad)).code).toBe(1);
});

test("--check never installs", async () => {
	const u = fake({ available: { version: "0.2.0", url: "https://example.test/r", installable: true } });
	const r = await run({ check: true }, u);
	expect(u.installed).toBe(0);
	expect(r.code).toBe(0);
	expect(r.out).toEqual(["v0.2.0 is available (you have v0.1.1).", "Release: https://example.test/r", "To install it, run: ouroboros update"]);
	const h = await run({ check: true }, fake({ available: { version: "0.2.0", installable: false, hint: "download it" } }));
	expect(h.out).toContain("download it");
	expect(h.code).toBe(0);
});

test("a source checkout only reports", async () => {
	const u = fake({ mode: "source", available: { version: "origin/main", installable: false, hint: "git pull" } });
	const r = await run({ check: false }, u);
	expect(u.installed).toBe(0);
	expect(r).toEqual({ code: 0, out: ["origin/main has new commits: git pull"], errs: [] });
	expect((await run({ check: false }, fake({ mode: "source" }))).code).toBe(0);
});

test("a custom info without progress gets the phase lines even on a TTY, and nothing goes to stdout", async () => {
	const u = fake({ available: { version: "0.2.0", installable: true } }, {}, [{ phase: "downloading", received: 1e6, total: 2e6 }, { phase: "verifying" }]);
	const out: string[] = [];
	const write = process.stdout.write;
	let wrote = "";
	process.stdout.write = ((chunk: string) => ((wrote += chunk), true)) as typeof process.stdout.write;
	try {
		expect(await runUpdateCommand(u, { name: "app", isTTY: true, out: { info: (l) => out.push(l), error: (l) => out.push(l) } })).toBe(0);
	} finally {
		process.stdout.write = write;
	}
	expect(wrote).toBe("");
	expect(out).toEqual(["Updating v0.1.1 to v0.2.0…", "Downloading…", "Verifying and installing…", "Updated to v0.2.0. Restart any running app to use it."]);
});
