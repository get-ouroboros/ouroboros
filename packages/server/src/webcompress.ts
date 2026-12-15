// Content-Encoding for the web UI's static files: negotiated from Accept-Encoding, served from a precompressed
// sibling (`x.js.br`, `x.js.gz`) when there is one, else compressed once and kept in memory.
import type { BunFile } from "bun";
import { brotliCompress, constants, gzip } from "node:zlib";
import { promisify } from "node:util";

type Encoding = "br" | "gzip";

/** Files by extension that are worth compressing. */
const COMPRESSIBLE = new Set(["wasm", "js", "mjs", "css", "html", "json", "webmanifest", "svg", "map", "txt", "xml"]);
/** Below this a file is sent as is: the saving is nothing and the headers cost as much. */
const MIN_COMPRESS_BYTES = 1024;
/** Above this a file is sent as is, so one request cannot pin a huge buffer in memory. */
const MAX_COMPRESS_BYTES = 64 * 1024 * 1024;
/** Brotli quality 6: a 13 MB wasm takes about 0.4 s and ends up near 4.3 MB (quality 5: 0.25 s, 4.7 MB; gzip 6: 0.35 s). */
const BROTLI_QUALITY = 6;
const GZIP_LEVEL = 6;

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

function isCompressible(file: string): boolean {
	const dot = file.lastIndexOf(".");
	return dot > file.lastIndexOf("/") && COMPRESSIBLE.has(file.slice(dot + 1).toLowerCase());
}

/** The encoding to use for an Accept-Encoding header: the higher-weighted of br and gzip (br on a tie), else undefined
 *  (identity). `q=0` excludes; `*` covers the unnamed. */
export function negotiate(header: string | null): Encoding | undefined {
	if (!header) return undefined;
	const q = new Map<string, number>();
	for (const part of header.split(",")) {
		const [name, ...params] = part.trim().toLowerCase().split(";");
		if (!name?.trim()) continue;
		let weight = 1;
		for (const p of params) {
			const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(p);
			if (m) weight = Number.isFinite(Number(m[1])) ? Number(m[1]) : 0;
		}
		q.set(name.trim(), weight);
	}
	const star = q.get("*") ?? 0;
	const br = q.get("br") ?? star;
	const gzipQ = q.get("gzip") ?? q.get("x-gzip") ?? star;
	return br > 0 && br >= gzipQ ? "br" : gzipQ > 0 ? "gzip" : undefined;
}

type Entry = { size: number; lastModified: number; bytes: Promise<Uint8Array | undefined> };
const cache = new Map<string, Entry>();

/** Compressed bytes of `file` (cached per path and encoding until its size or mtime changes; concurrent callers share
 *  one compression), or undefined when it should go uncompressed (too small or large, or compression failed). */
function compressed(key: string, file: BunFile, encoding: Encoding): Promise<Uint8Array | undefined> {
	const { size, lastModified } = file;
	if (size < MIN_COMPRESS_BYTES || size > MAX_COMPRESS_BYTES) return Promise.resolve(undefined);
	const id = `${encoding}:${key}`;
	const hit = cache.get(id);
	if (hit && hit.size === size && hit.lastModified === lastModified) return hit.bytes;
	const entry: Entry = { size, lastModified, bytes: Promise.resolve(undefined) };
	entry.bytes = (async () => {
		try {
			const input = Buffer.from(await file.arrayBuffer());
			return encoding === "br"
				? await brotli(input, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: input.length } })
				: await gz(input, { level: GZIP_LEVEL });
		} catch {
			// Only drop our own entry: a newer one may have replaced it meanwhile.
			if (cache.get(id) === entry) cache.delete(id);
			return undefined;
		}
	})();
	cache.set(id, entry);
	return entry.bytes;
}

/** The body to send for the static web file `file` (read from `path`): compressed per `acceptEncoding` when its type
 *  compresses well, from `sibling(ext)` (a precompressed `.br` / `.gz` file's path, if any) or compressed here.
 *  `vary` is set when the answer depends on Accept-Encoding. */
export async function webFileBody(file: string, path: string, body: BunFile, acceptEncoding: string | null, sibling: (ext: "br" | "gz") => string | undefined): Promise<{ content: BodyInit; encoding?: Encoding; vary: boolean }> {
	if (!isCompressible(file)) return { content: body, vary: false };
	const encoding = negotiate(acceptEncoding);
	if (!encoding) return { content: body, vary: true };
	const siblingPath = sibling(encoding === "br" ? "br" : "gz");
	const pre = siblingPath ? Bun.file(siblingPath) : undefined;
	if (pre && (await pre.exists())) return { content: pre, encoding, vary: true };
	const bytes = await compressed(path, body, encoding);
	return bytes ? { content: bytes as BodyInit, encoding, vary: true } : { content: body, vary: true };
}
