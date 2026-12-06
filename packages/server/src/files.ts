// Non-image files attached to user messages: validated (they arrive as untrusted JSON from the page), saved under
// the workspace's .ouroboros/attachments (inside the workspace, so every backend's file tools may read them; the
// folder ignores itself in git), and listed in the prompt by path.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { MAX_FILE_BYTES, MAX_FILES, formatBytes, type FileRef } from "@get-ouroboros/ouroboros-protocol/types";
import { base64Bytes, isBase64 } from "./images.ts";

const MB = MAX_FILE_BYTES / 1024 / 1024;

/** Where a workspace's attachments go. */
export const attachmentsRoot = (cwd: string) => join(resolve(cwd), ".ouroboros", "attachments");

/** A safe file name: no directories, control characters or reserved names; at most 120 characters. */
export function sanitizeFileName(name: string): string {
	let n = basename(name.replace(/\\/g, "/"))
		// oxlint-disable-next-line no-control-regex -- control characters are what this strips
		.replace(/[\u0000-\u001f\u007f<>:"|?*/]/g, "_")
		.trim()
		.replace(/^\.+/, "");
	if (n.length > 120) {
		const ext = /\.[^.]{1,10}$/.exec(n)?.[0] ?? "";
		n = n.slice(0, 120 - ext.length) + ext;
	}
	return n || "file";
}

export type Parsed = { name: string; mimeType?: string; data: string } | { ref: FileRef };

/** Checks names, encoding, count and size (or that a referenced earlier attachment still exists); throws a readable error. */
export function parseFiles(raw: unknown, cwd: string): Parsed[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!Array.isArray(raw)) throw new Error("Files must be a list.");
	if (!raw.length) return undefined;
	if (raw.length > MAX_FILES) throw new Error(`Too many files: at most ${MAX_FILES} per message.`);
	const root = attachmentsRoot(cwd) + sep;
	return raw.map((f, i): Parsed => {
		const o = (f ?? {}) as Record<string, unknown>;
		const label = typeof o.name === "string" && o.name ? o.name : `File ${i + 1}`;
		const mimeType = typeof o.mimeType === "string" && o.mimeType.length <= 200 ? o.mimeType : undefined;
		if (typeof o.path === "string") {
			const path = resolve(o.path);
			const st = path.startsWith(root) ? statSync(path, { throwIfNoEntry: false }) : undefined;
			if (!st?.isFile()) throw new Error(`${basename(path)} is no longer available; attach it again.`);
			return { ref: { name: basename(path), path, size: st.size, ...(mimeType && { mimeType }) } };
		}
		if (!isBase64(o.data)) throw new Error(`${label}: the data is not valid base64.`);
		const bytes = base64Bytes(o.data);
		if (bytes > MAX_FILE_BYTES) throw new Error(`${label} is ${(bytes / 1024 / 1024).toFixed(1)} MB; the limit is ${MB} MB.`);
		return { name: sanitizeFileName(typeof o.name === "string" ? o.name : ""), data: o.data, ...(mimeType && { mimeType }) };
	});
}

/** Saves a message's parsed files (see parseFiles) into a folder of their own; undefined when there are none. */
export async function saveFiles(parsed: Parsed[] | undefined, cwd: string): Promise<FileRef[] | undefined> {
	if (!parsed) return undefined;
	const base = join(resolve(cwd), ".ouroboros");
	const dir = join(attachmentsRoot(cwd), randomUUID());
	if (parsed.some((f) => !("ref" in f))) {
		await mkdir(dir, { recursive: true });
		await writeFile(join(base, ".gitignore"), "# Ouroboros chat attachments\n*\n", { flag: "wx" }).catch(() => {});
	}
	const used = new Set<string>();
	const refs: FileRef[] = [];
	for (const f of parsed) {
		if ("ref" in f) {
			refs.push(f.ref);
			continue;
		}
		let name = f.name;
		for (let k = 2; used.has(name.toLowerCase()); k++) name = f.name.replace(/(\.[^.]*)?$/, (ext) => ` (${k})${ext}`);
		used.add(name.toLowerCase());
		const path = join(dir, name);
		const buf = Buffer.from(f.data, "base64");
		await writeFile(path, buf);
		refs.push({ name, path, size: buf.length, ...(f.mimeType && { mimeType: f.mimeType }) });
	}
	return refs;
}

/** The prompt note listing attached files ("" without any). */
export function fileNote(files: FileRef[] | undefined): string {
	if (!files?.length) return "";
	const lines = files.map((f) => `- ${f.path} (${formatBytes(f.size)}${f.mimeType ? `, ${f.mimeType}` : ""})`);
	return `[The user attached ${files.length === 1 ? "a file" : `${files.length} files`}; read ${files.length === 1 ? "it" : "them"} with your tools:\n${lines.join("\n")}]`;
}

/** text with the files note appended. */
export const withFileNote = (text: string, files: FileRef[] | undefined) => {
	const note = fileNote(files);
	return note ? (text ? `${text}\n\n${note}` : note) : text;
};
