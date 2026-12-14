import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_FILE_BYTES, MAX_FILES, type BackendKind, type FileRef } from "@get-ouroboros/ouroboros-protocol/types";
import { attachmentsRoot, fileNote, parseFiles, sanitizeFileName, saveFiles } from "../src/files.ts";
import { Session, type SessionEvent } from "../src/session.ts";
import { FakeBackend } from "./fake-backend.ts";

const cwd = mkdtempSync(join(tmpdir(), "ouro-files-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const TXT = { name: "notes.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") };

function setup() {
	const created: FakeBackend[] = [];
	const session = new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			created.push(b);
			return b;
		},
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(e));
	return { session, builder: created[0]!, events };
}

test("sanitizeFileName strips directories and unsafe characters", () => {
	expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
	expect(sanitizeFileName("..\\..\\x.txt")).toBe("x.txt");
	expect(sanitizeFileName("..")).toBe("file");
	expect(sanitizeFileName("")).toBe("file");
	expect(sanitizeFileName(".env")).toBe("env");
	expect(sanitizeFileName("a\u0000b:c.md")).toBe("a_b_c.md");
	expect(sanitizeFileName("x".repeat(300) + ".pdf")).toHaveLength(120);
});

test("parseFiles checks count, encoding, size and references", () => {
	expect(parseFiles(undefined, cwd)).toBeUndefined();
	expect(parseFiles([], cwd)).toBeUndefined();
	expect(() => parseFiles("x", cwd)).toThrow(/must be a list/);
	expect(() => parseFiles(Array.from({ length: MAX_FILES + 1 }, () => TXT), cwd)).toThrow(/Too many files/);
	expect(() => parseFiles([{ name: "a", data: "not base64!" }], cwd)).toThrow(/not valid base64/);
	const big = "A".repeat(Math.ceil(((MAX_FILE_BYTES + 3) * 4) / 3 / 4) * 4);
	expect(() => parseFiles([{ name: "big.bin", data: big }], cwd)).toThrow(/big\.bin is 10\.0 MB; the limit is 10 MB/);
	// Only files an earlier message saved can be referenced.
	expect(() => parseFiles([{ path: "/etc/passwd" }], cwd)).toThrow(/no longer available/);
	expect(() => parseFiles([{ path: join(attachmentsRoot(cwd), "..", "..", "x") }], cwd)).toThrow(/no longer available/);
	// No type and empty files are fine.
	expect(parseFiles([{ name: "empty", data: "" }], cwd)).toEqual([{ name: "empty", data: "" }]);
});

test("saveFiles writes into the workspace's ignored attachments folder, de-duplicating names", async () => {
	const refs = (await saveFiles(parseFiles([TXT, { ...TXT, name: "../notes.txt" }], cwd), cwd))!;
	expect(refs.map((r) => r.name)).toEqual(["notes.txt", "notes (2).txt"]);
	for (const r of refs) {
		expect(r.path.startsWith(attachmentsRoot(cwd))).toBe(true);
		expect(readFileSync(r.path, "utf8")).toBe("hello");
		expect(r.size).toBe(5);
	}
	expect(readFileSync(join(cwd, ".ouroboros", ".gitignore"), "utf8")).toContain("*");
	// A reference to a saved file comes back as is.
	expect(await saveFiles(parseFiles([{ path: refs[0]!.path }], cwd), cwd)).toEqual([{ name: "notes.txt", path: refs[0]!.path, size: 5 }]);
	expect(fileNote(refs)).toContain(refs[1]!.path);
});

test("chat saves files, lists them in the prompt and shows them on the user message", async () => {
	const { session, builder, events } = setup();
	await session.chat("builder", "summarize", undefined, undefined, [TXT]);
	const user = events.find((e) => e.type === "user") as { text: string; files: FileRef[] };
	expect(user.text).toBe("summarize");
	expect(user.files).toHaveLength(1);
	const path = user.files[0]!.path;
	expect(existsSync(path)).toBe(true);
	expect(builder.prompts.at(-1)).toBe(`summarize\n\n${fileNote(user.files)}`);
	expect(builder.sentImages.at(-1)).toBeUndefined();
	// Files alone are a message.
	await session.chat("builder", "", undefined, undefined, [TXT]);
	expect(builder.prompts.at(-1)).toStartWith("[The user attached a file");
	await expect(session.chat("builder", "", undefined, undefined, [])).rejects.toThrow(/Empty message/);
});

test("steers and loop tasks carry the files note", async () => {
	const { session, builder, events } = setup();
	builder.replies = ["hang", "ok"];
	builder.canSteer = false;
	const running = session.chat("builder", "build");
	await session.steer("builder", "also", undefined, undefined, undefined, [TXT]);
	expect(events.find((e) => e.type === "user" && e.source === "steer")).toMatchObject({ text: "also", files: [{ name: "notes.txt" }] });
	await session.sendNow("builder");
	await running;
	expect(builder.prompts.at(-1)).toContain("also\n\n[The user attached a file");

	await session.startLoop("fix it", undefined, [TXT]);
	expect(builder.prompts.some((p) => p.includes("fix it\n\n[The user attached a file"))).toBe(true);
});
