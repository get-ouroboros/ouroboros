// Validation of images attached to user messages (they arrive as untrusted JSON from the page).

import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_IMAGES, type ImageAttachment, type ImageType } from "@get-ouroboros/ouroboros-protocol/types";

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decoded size of a base64 string. */
export const base64Bytes = (b64: string) => Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

/** Whether s is a (possibly empty) padded base64 string. */
export const isBase64 = (s: unknown): s is string => typeof s === "string" && s.length % 4 === 0 && BASE64.test(s);

/** Checks type, encoding, count and size; returns a clean copy (undefined when there are none). Throws a readable error. */
export function parseImages(raw: unknown): ImageAttachment[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!Array.isArray(raw)) throw new Error("Images must be a list.");
	if (!raw.length) return undefined;
	if (raw.length > MAX_IMAGES) throw new Error(`Too many images: at most ${MAX_IMAGES} per message.`);
	return raw.map((img, i) => {
		const n = raw.length > 1 ? ` ${i + 1}` : "";
		const { mimeType, data } = (img ?? {}) as Record<string, unknown>;
		if (typeof mimeType !== "string" || !IMAGE_TYPES.includes(mimeType as ImageType)) {
			throw new Error(`Image${n}: unsupported type ${JSON.stringify(mimeType)}; use PNG, JPEG, GIF or WebP.`);
		}
		if (!isBase64(data) || !data) {
			throw new Error(`Image${n}: the data is not valid base64.`);
		}
		const bytes = base64Bytes(data);
		if (bytes > MAX_IMAGE_BYTES) {
			throw new Error(`Image${n} is ${(bytes / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
		}
		return { mimeType: mimeType as ImageType, data };
	});
}
