// Saved images: each screenshot is stored once, as its own file named by its content ref, in one directory shared by
// all sessions (<sessionsDir>/images), so history.json holds refs instead of megabytes of base64 and a fork's
// restored history can reference its source's images. Nothing deletes sessions, so nothing collects these.
// Also what names an image (imageRef) and the walk over the images an event carries, shared with the replay form.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol/events";
import type { ImageAttachment } from "@get-ouroboros/ouroboros-protocol/types";

const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);

/** Pixel size of an image, read from its header; undefined when it isn't one this can parse. */
export function imageSize(b: Uint8Array): { width: number; height: number } | undefined {
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const u8 = (i: number) => b[i]!;
	if (b.length >= 24 && u8(0) === 0x89 && u8(1) === 0x50 && u8(2) === 0x4e && u8(3) === 0x47) return ok(v.getUint32(16), v.getUint32(20));
	if (b.length >= 10 && u8(0) === 0x47 && u8(1) === 0x49 && u8(2) === 0x46) return ok(v.getUint16(6, true), v.getUint16(8, true));
	if (b.length >= 4 && u8(0) === 0xff && u8(1) === 0xd8) {
		let i = 2;
		while (i + 9 <= b.length) {
			if (u8(i) !== 0xff) return undefined;
			const m = u8(i + 1);
			if (m === 0xff) i++;
			else if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) i += 2;
			else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok(v.getUint16(i + 7), v.getUint16(i + 5));
			else i += 2 + v.getUint16(i + 2);
		}
		return undefined;
	}
	if (b.length >= 30 && String.fromCharCode(u8(0), u8(1), u8(2), u8(3)) === "RIFF" && String.fromCharCode(u8(8), u8(9), u8(10), u8(11)) === "WEBP") {
		const kind = String.fromCharCode(u8(12), u8(13), u8(14), u8(15));
		if (kind === "VP8X") return ok((u8(24) | (u8(25) << 8) | (u8(26) << 16)) + 1, (u8(27) | (u8(28) << 8) | (u8(29) << 16)) + 1);
		if (kind === "VP8L" && u8(20) === 0x2f) {
			const bits = v.getUint32(21, true);
			return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
		}
		if (kind === "VP8 " && u8(23) === 0x9d && u8(24) === 0x01 && u8(25) === 0x2a) return ok(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
	}
	return undefined;
}

/** Base64 characters decoded to read a header: 64 KB of bytes, enough for the SOF of nearly every JPEG. */
const PREFIX_CHARS = 87384;

/** Size of a base64 image; a JPEG whose SOF lies past the prefix is decoded whole. */
export function base64ImageSize(data: string): { width: number; height: number } | undefined {
	try {
		const head = imageSize(Buffer.from(data.slice(0, PREFIX_CHARS), "base64"));
		if (head || data.length <= PREFIX_CHARS || !data.startsWith("/9j/")) return head;
		return imageSize(Buffer.from(data, "base64"));
	} catch {
		return undefined;
	}
}

/** The ref (and pixel size) of each image object, so it is hashed and parsed once. */
const refForms = new WeakMap<object, { ref: string; width?: number; height?: number }>();

/** The ref (and pixel size) of an image with data, cached per object. The ref is a content hash, so the same image
 *  has the same ref in every replay, restart and session, and names its file in the ImageStore. */
export function imageRef(img: { mimeType: string; data: string }): { ref: string; width?: number; height?: number } {
	let f = refForms.get(img);
	if (!f) {
		const ref = new Bun.CryptoHasher("sha256").update(`${img.mimeType}:${img.data}`).digest("hex").slice(0, 32);
		f = { ref, ...base64ImageSize(img.data) };
		refForms.set(img, f);
	}
	return f;
}

type Img = { mimeType: string; data: string };

/** The event with each image that still has data (an agent image, a user message's images) passed through `fn`:
 *  a new object when any changed, else the event itself. Never mutates it. */
export function mapEventImages(e: SessionEvent, fn: <T extends Img>(img: T) => T): SessionEvent {
	if (e.type === "agent" && e.event.type === "image" && e.event.data) return { ...e, event: fn(e.event) };
	if (e.type === "user" && "images" in e && e.images?.some((i) => i.data)) return { ...e, images: e.images.map((i): ImageAttachment => (i.data ? fn(i) : i)) } as SessionEvent;
	return e;
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const REF_RE = /^[0-9a-f]{32}$/;

export class ImageStore {
	/** Refs known to be on disk, so each file is checked and written once. */
	private known = new Set<string>();

	constructor(private dir: string) {}

	/** The ref form of an image ({...img, data: "", ref, width?, height?}) after saving its file. Images without
	 *  data, or of a type this doesn't store, are returned as they are. */
	put<T extends Img>(img: T): T & { ref?: string; width?: number; height?: number } {
		const ext = EXT[img.mimeType];
		if (!img.data || !ext) return img;
		const f = imageRef(img);
		if (!this.known.has(f.ref)) {
			const file = join(this.dir, `${f.ref}.${ext}`);
			if (!existsSync(file)) {
				mkdirSync(this.dir, { recursive: true });
				// The directory is shared by every session and process: a temp name of its own, so concurrent saves of
				// the same image never touch each other's file.
				const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
				try {
					writeFileSync(tmp, Buffer.from(img.data, "base64"));
					renameSync(tmp, file);
				} catch (e) {
					rmSync(tmp, { force: true });
					throw e;
				}
			}
			this.known.add(f.ref);
		}
		return { ...img, data: "", ...f };
	}

	/** The event with its images saved and in ref form (the same object when it has none). */
	putEvent(e: SessionEvent): SessionEvent {
		return mapEventImages(e, (img) => this.put(img));
	}

	/** A saved image by ref; undefined for anything but a well-formed ref or a missing file. */
	get(ref: string): { mimeType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
		if (!REF_RE.test(ref)) return undefined;
		for (const [mimeType, ext] of Object.entries(EXT)) {
			try {
				return { mimeType, bytes: readFileSync(join(this.dir, `${ref}.${ext}`)) };
			} catch {}
		}
		return undefined;
	}
}
