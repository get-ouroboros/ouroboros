// Attachments for a composer: paperclip button, paste and drag-and-drop onto its chat pane, image thumbnails and file
// chips with remove buttons. Images go to the model as images; other files are saved by the server and their paths
// are given to the agent.
//
// An embedding app can keep its own drop area inside a pane: mark the element (or an ancestor of what is dropped on)
// with a `data-drop-target` attribute. The pane's drop zone then ignores dragover and drop events inside it (no
// highlight, no preventDefault, nothing attached), so the element's own handlers decide. The highlight is cleared
// in the capture phase, so the element's handlers may stopPropagation. Those handlers call
// preventDefault themselves; guardPageDrops runs later (window, bubbling) and leaves handled events alone.

import { token } from "@get-ouroboros/ouroboros-client";
import {
	type FileAttachment,
	formatBytes,
	formatLimit,
	IMAGE_TYPES,
	type ImageAttachment,
	type ImageType,
	MAX_ATTACHMENTS_BYTES,
	MAX_FILE_BYTES,
	MAX_FILES,
	MAX_IMAGE_BYTES,
	MAX_IMAGES,
} from "@get-ouroboros/ouroboros-protocol";
import s from "./composer.module.css";
import { flash } from "./flash.ts";
import { autoFocus, el, icon, ui } from "./dom.ts";
import { inNestedDropTarget } from "./dropTarget.ts";

/** What a message carries besides its text; empty lists are left out. */
export interface Taken {
	images?: ImageAttachment[];
	files?: FileAttachment[];
}

/** Bytes of the attached files read so far, of all of them. */
export interface ReadProgress {
	loaded: number;
	total: number;
}

/** What an attachment looks like in the pending bubble. */
export interface Chip {
	name: string;
	size: number;
}

export interface Attachments {
	count(): number;
	/** The attached files' names and sizes, as `take` would take them. */
	list(): Chip[];
	/** The attached images and files, read as base64 (reporting progress as they are read); clears the composer's attachments. */
	take(onProgress?: (p: ReadProgress) => void): Promise<Taken>;
}

interface Item {
	name: string;
	size: number;
	/** Bytes read so far; reading starts when the file is attached. */
	loaded: number;
	onRead?: () => void;
	url?: string;
	node: HTMLElement;
	image: boolean;
	data: Promise<ImageAttachment | FileAttachment>;
}

/** The largest non-image file by the "Max upload size" setting (until the server sends it, the default). */
let settingFileBytes = MAX_FILE_BYTES;
/** The host app's own limit (`maxFileBytes` in startServer), which wins over the setting; undefined without one. */
let hostLimit: number | "unlimited" | undefined;
const limitListeners = new Set<() => void>();
const limitChanged = () => {
	for (const fn of limitListeners) fn();
};

/** Applies the server's current setting to the picker hint and to later size checks (unless the host overrides it). */
export function setMaxUploadMB(megabytes: number) {
	settingFileBytes = megabytes * 1024 * 1024;
	limitChanged();
}

/** Applies the host's limit, which wins over the setting; "unlimited" is no limit per file, undefined removes the override. */
export function setHostUploadLimit(limit: number | "unlimited" | undefined) {
	hostLimit = limit;
	limitChanged();
}

/** The largest non-image file to accept. With "unlimited", only the total per message (MAX_ATTACHMENTS_BYTES) limits it. */
function maxFileBytes(): number {
	if (hostLimit === undefined) return settingFileBytes;
	return hostLimit === "unlimited" ? Infinity : Math.min(hostLimit, MAX_ATTACHMENTS_BYTES);
}

/** The picker hint's words for non-image files. A host limit above the total per message can't be reached, so isn't promised. */
function fileHint(): string {
	const unreachable = hostLimit === "unlimited" || (hostLimit !== undefined && hostLimit > MAX_ATTACHMENTS_BYTES);
	return unreachable
		? `other files with no size limit of their own, up to ${formatLimit(MAX_ATTACHMENTS_BYTES)} per message in total`
		: `other files up to ${formatLimit(maxFileBytes())} each`;
}

/** Where the server serves a replayed image it sent by reference instead of inline. The ref is a content hash, so the
 *  URL names no session: one cached copy serves every session (and fork) showing the image. */
export const eventImageUrl = (ref: string) => `/event-image?token=${encodeURIComponent(token ?? "")}&ref=${encodeURIComponent(ref)}`;

function readBase64(file: Blob, onProgress: (loaded: number) => void): Promise<string> {
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onprogress = (ev) => onProgress(ev.loaded);
		r.onload = () => {
			// Past the browser's longest string, Chrome loads an empty result instead of failing; an empty file's is "data:".
			const url = String(r.result);
			const comma = url.indexOf(",");
			// A slice of the result, not a copy of a string that may be hundreds of MB.
			const data = comma < 0 ? "" : url.slice(comma + 1);
			if (data.length === 4 * Math.ceil(file.size / 3)) resolve(data);
			else reject(new Error(`Could not read all of ${(file as File).name || "the file"}; it may be too large for this browser.`));
		};
		r.onerror = () => reject(new Error(`Could not read ${(file as File).name || "the file"}${file.type ? "" : " (folders can't be attached)"}.`));
		r.readAsDataURL(file);
	});
}

const hasFiles = (ev: DragEvent) => !!ev.dataTransfer?.types.includes("Files");
const isImage = (file: File) => IMAGE_TYPES.includes(file.type as ImageType);

/**
 * Wire attachments into a composer form: thumbnails go above `input`'s field, the attach button into `bar` at `before`.
 * Files dropped anywhere on `zone` (the whole chat pane: transcript and composer) are attached; the pane and the
 * form highlight while dragging.
 */
export function initAttachments(form: HTMLFormElement, input: HTMLTextAreaElement, bar: HTMLElement, before: Element | null, zone: HTMLElement): Attachments {
	let items: Item[] = [];
	const thumbs = el("div", s.thumbs);
	thumbs.hidden = true;
	// Above the whole field, not inside it: the command highlight's mirror covers the field from its top, so anything
	// before the textarea in there would push it out of line with the mirror's text.
	(input.closest(`.${s.field}`) ?? input).before(thumbs);

	const picker = el("input");
	picker.type = "file";
	picker.multiple = true;
	picker.hidden = true;
	const attach = el("button", `${ui.ghost} ${ui.round} ${s.attach}`);
	attach.type = "button";
	const setTitle = () => {
		attach.title = `Attach files: images up to ${formatLimit(MAX_IMAGE_BYTES)}, ${fileHint()}. You can also paste them or drop them anywhere on the chat.`;
	};
	setTitle();
	limitListeners.add(setTitle);
	attach.setAttribute("aria-label", "Attach files");
	attach.append(icon("clip"));
	bar.insertBefore(attach, before);
	bar.append(picker);
	attach.addEventListener("click", () => picker.click());
	picker.addEventListener("change", () => {
		add([...(picker.files ?? [])]);
		picker.value = "";
	});

	const remove = (item: Item) => {
		if (item.url) URL.revokeObjectURL(item.url);
		item.node.remove();
		items = items.filter((i) => i !== item);
		thumbs.hidden = !items.length;
	};

	function add(files: File[]) {
		const errors: string[] = [];
		for (const file of files) {
			const image = isImage(file);
			const name = file.name || (image ? "Pasted image" : "Pasted file");
			const [maxBytes, max, kind] = image ? [MAX_IMAGE_BYTES, MAX_IMAGES, "images"] : [maxFileBytes(), MAX_FILES, "files"];
			if (file.size > maxBytes) errors.push(`${name} is ${formatBytes(file.size)}; ${kind} can be up to ${formatLimit(maxBytes)}.`);
			else if (items.filter((i) => i.image === image).length >= max) errors.push(`At most ${max} ${kind} per message.`);
			else if (hostLimit !== undefined && items.reduce((n, i) => n + i.size, file.size) > MAX_ATTACHMENTS_BYTES) {
				errors.push(`${name} doesn't fit: a message can carry up to ${formatLimit(MAX_ATTACHMENTS_BYTES)} of attachments in total.`);
			} else {
				let node: HTMLElement, url: string | undefined, data: Item["data"];
				const read = () =>
					readBase64(file, (loaded) => {
						item.loaded = loaded;
						item.onRead?.();
					}).then((d) => {
						item.loaded = file.size;
						item.onRead?.();
						return d;
					});
				if (image) {
					url = URL.createObjectURL(file);
					node = el("div", s.thumb);
					const img = node.appendChild(el("img"));
					img.src = url;
					img.alt = name;
					node.title = name;
					data = read().then((d) => ({ mimeType: file.type as ImageType, data: d }));
				} else {
					node = el("div", s.fileChip);
					node.title = `${name} (${formatBytes(file.size)})`;
					node.append(icon("file"), el("span", s.fileName, name), el("span", s.fileSize, formatBytes(file.size)));
					data = read().then((d) => ({ name, ...(file.type && { mimeType: file.type }), data: d }));
				}
				// A failed read is reported when the message takes it; until then it must not count as unhandled.
				data.catch(() => {});
				const item: Item = { name, size: file.size, loaded: 0, url, node, image, data };
				const x = node.appendChild(el("button", s.thumbRemove));
				x.type = "button";
				x.setAttribute("aria-label", `Remove ${name}`);
				x.title = "Remove";
				x.append(icon("cross"));
				x.addEventListener("click", () => {
					remove(item);
					autoFocus(input);
				});
				thumbs.append(node);
				items.push(item);
			}
		}
		thumbs.hidden = !items.length;
		if (errors.length) flash([...new Set(errors)].join(" "));
	}

	input.addEventListener("paste", (ev) => {
		const files = [...(ev.clipboardData?.files ?? [])];
		if (!files.length) return;
		// Copying an image from a page may also carry its URL as text; the file is what was meant.
		ev.preventDefault();
		add(files);
	});

	const dragging = (on: boolean) => {
		form.classList.toggle(s.dragging, on);
		zone.classList.toggle(s.paneDragging, on);
	};
	const nested = (ev: Event) => inNestedDropTarget(zone, ev.target);
	// A nested handler may stopPropagation, so the pane's bubble listeners would never see the event and the highlight
	// would stay on: clear it in the capture phase (nothing is stopped or prevented here).
	for (const type of ["dragover", "drop"] as const) zone.addEventListener(type, (ev) => nested(ev) && dragging(false), true);
	zone.addEventListener("dragover", (ev) => {
		// Already cleared in the capture phase; no preventDefault, so the nested element decides.
		if (nested(ev)) return;
		if (!hasFiles(ev) || input.disabled) return;
		ev.preventDefault();
		ev.dataTransfer!.dropEffect = "copy";
		dragging(true);
	});
	zone.addEventListener("dragleave", (ev) => {
		if (!zone.contains(ev.relatedTarget as Node | null)) dragging(false);
	});
	zone.addEventListener("drop", (ev) => {
		dragging(false);
		if (nested(ev)) return;
		if (!hasFiles(ev) || input.disabled) return;
		ev.preventDefault();
		add([...ev.dataTransfer!.files]);
		autoFocus(input);
	});

	return {
		count: () => items.length,
		list: () => items.map(({ name, size }) => ({ name, size })),
		async take(onProgress) {
			const taken = items;
			if (onProgress) {
				const total = taken.reduce((n, i) => n + i.size, 0);
				const report = () => onProgress({ loaded: taken.reduce((n, i) => n + i.loaded, 0), total });
				for (const i of taken) i.onRead = report;
				report();
			}
			const data = Promise.all(taken.map((i) => i.data));
			taken.forEach(remove);
			const all = await data;
			const images = all.filter((_, i) => taken[i]!.image) as ImageAttachment[];
			const files = all.filter((_, i) => !taken[i]!.image) as FileAttachment[];
			return { ...(images.length && { images }), ...(files.length && { files }) };
		},
	};
}

/** A file dropped outside a chat pane would make the browser navigate to it. */
export function guardPageDrops() {
	for (const type of ["dragover", "drop"] as const) {
		window.addEventListener(type, (ev) => {
			if (hasFiles(ev) && !ev.defaultPrevented) {
				ev.preventDefault();
				ev.dataTransfer!.dropEffect = "none";
			}
		});
	}
}
