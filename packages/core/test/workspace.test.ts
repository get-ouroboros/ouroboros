import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirs, resolveWorkspace } from "../src/workspace.ts";

const base = mkdtempSync(join(tmpdir(), "workspace-test-"));
const root = join(base, "root");
const outside = join(base, "outside");
for (const d of ["b", "a/inner", "C", ".hidden", "node_modules"]) mkdirSync(join(root, d), { recursive: true });
mkdirSync(outside);
writeFileSync(join(root, "file.txt"), "x");
symlinkSync(join(root, "a"), join(root, "link-in"));
symlinkSync(outside, join(root, "link-out"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("resolveWorkspace: the root and directories inside it", () => {
	expect(resolveWorkspace(root)).toEqual({ cwd: root, path: "" });
	expect(resolveWorkspace(root, "a/inner")).toEqual({ cwd: join(root, "a/inner"), path: "a/inner" });
	expect(resolveWorkspace(root, join(root, "b"))).toEqual({ cwd: join(root, "b"), path: "b" });
	expect(resolveWorkspace(root, "link-in")).toEqual({ cwd: join(root, "a"), path: "a" });
});

test("resolveWorkspace: outside, files and missing directories throw", () => {
	expect(() => resolveWorkspace(root, "..")).toThrow(/is outside/);
	expect(() => resolveWorkspace(root, outside)).toThrow(/is outside/);
	expect(() => resolveWorkspace(root, "link-out")).toThrow(/is outside/);
	expect(() => resolveWorkspace(root, "file.txt")).toThrow(/is not a directory/);
	expect(() => resolveWorkspace(root, "missing")).toThrow(/No such directory: missing/);
});

test("listDirs: sorted subdirectories, without files, hidden ones, node_modules or links outside", () => {
	expect(listDirs(root)).toEqual({ root, path: "", dirs: ["a", "b", "C", "link-in"] });
	expect(listDirs(root, "link-in")).toEqual({ root, path: "a", dirs: ["inner"] });
});
