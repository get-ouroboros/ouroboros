// Attachments for a composer: paperclip button, paste and drag-and-drop onto its chat pane, image thumbnails and file
// chips with remove buttons. Images go to the model as images; other files are saved by the server and their paths
// are given to the agent.
//
// An embedding app can keep its own drop area inside a pane: mark the element (or an ancestor of what is dropped on)
// with a `data-drop-target` attribute. The pane's drop zone then ignores dragover and drop events inside it (no
// highlight, no preventDefault, nothing attached), so the element's own handlers decide. The highlight is cleared
// in the capture phase, so the element's handlers may stopPropagation. Those handlers call
// preventDefault themselves; guardPageDrops runs later (window, bubbling) and leaves handled events alone.

import {
	type FileAttachment,
	formatBytes,
	IMAGE_TYPES,
	type ImageAttachment,
	type ImageType,
	MAX_FILE_BYTES,
	MAX_FILES,
	MAX_IMAGE_BYTES,
	MAX_IMAGES,
} from "@get-ouroboros/ouroboros-protocol";
import s from "./composer.module.css";
import { flash, token } from "./connection.ts";
import { el, icon, ui } from "./dom.ts";
import { inNestedDropTarget } from "./dropTarget.ts";

/** What a message carries besides its text; empty lists are left out. */
export interface Taken {
	images?: ImageAttachment[];
	files?: FileAttachment[];
}

export interface Attachments {
	count(): number;
	/** The attached images and files, read as base64; clears the composer's attachments. */
	take(): Promise<Taken>;
}

interface Item {
	url?: string;
	node: HTMLElement;
	image: boolean;
	data: Promise<ImageAttachment | FileAttachment>;
}

const IMAGE_MB = MAX_IMAGE_BYTES / 1024 / 1024;
const FILE_MB = MAX_FILE_BYTES / 1024 / 1024;

/** Where the server serves a replayed image it sent by reference instead of inline. The ref is a content hash, so the
 *  URL names no session: one cached copy serves every session (and fork) showing the image. */
export const eventImageUrl = (ref: string) => `/event-image?token=${encodeURIComponent(token ?? "")}&ref=${encodeURIComponent(ref)}`;

/** Images ready to send back to the server: any that came as a reference are fetched and base64ed (a resend
 *  must carry the bytes, not the empty `data` of a replayed image). */
export function inlineImages(images: ImageAttachment[]): Promise<ImageAttachment[]> {
	return Promise.all(images.map(async ({ mimeType, data, ref }) => {
		if (!ref) return { mimeType, data };
		const res = await fetch(eventImageUrl(ref));
		if (!res.ok) throw new Error("Could not load an attached image to resend.");
		return { mimeType, data: await readBase64(await res.blob()) };
	}));
}

function readBase64(file: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
		r.onerror = () => reject(new Error(`Could not read ${(file as File).name || "the file"}${file.type ? "" : " (folders can't be attached)"}.`));
		r.readAsDataURL(file);
	});
}

const hasFiles = (ev: DragEvent) => !!ev.dataTransfer?.types.includes("Files");
const isImage = (file: File) => IMAGE_TYPES.includes(file.type as ImageType);

/**
 * Wire attachments into a composer form: thumbnails go before `input`, the attach button into `bar` at `before`.
 * Files dropped anywhere on `zone` (the whole chat pane: transcript and composer) are attached; the pane and the
 * form highlight while dragging.
 */
export function initAttachments(form: HTMLFormElement, input: HTMLTextAreaElement, bar: HTMLElement, before: Element | null, zone: HTMLElement): Attachments {
	let items: Item[] = [];
	const thumbs = el("div", s.thumbs);
	thumbs.hidden = true;
	input.before(thumbs);

	const picker = el("input");
	picker.type = "file";
	picker.multiple = true;
	picker.hidden = true;
	const attach = el("button", `${ui.ghost} ${ui.round} ${s.attach}`);
	attach.type = "button";
	attach.title = `Attach files: images up to ${IMAGE_MB} MB, other files up to ${FILE_MB} MB each. You can also paste them or drop them anywhere on the chat.`;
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
			const [maxBytes, max, kind] = image ? [MAX_IMAGE_BYTES, MAX_IMAGES, "images"] : [MAX_FILE_BYTES, MAX_FILES, "files"];
			if (file.size > maxBytes) errors.push(`${name} is ${(file.size / 1024 / 1024).toFixed(1)} MB; ${kind} can be up to ${maxBytes / 1024 / 1024} MB.`);
			else if (items.filter((i) => i.image === image).length >= max) errors.push(`At most ${max} ${kind} per message.`);
			else {
				let node: HTMLElement, url: string | undefined, data: Item["data"];
				if (image) {
					url = URL.createObjectURL(file);
					node = el("div", s.thumb);
					const img = node.appendChild(el("img"));
					img.src = url;
					img.alt = name;
					node.title = name;
					data = readBase64(file).then((d) => ({ mimeType: file.type as ImageType, data: d }));
				} else {
					node = el("div", s.fileChip);
					node.title = `${name} (${formatBytes(file.size)})`;
					node.append(icon("file"), el("span", s.fileName, name), el("span", s.fileSize, formatBytes(file.size)));
					data = readBase64(file).then((d) => ({ name, ...(file.type && { mimeType: file.type }), data: d }));
				}
				const item: Item = { url, node, image, data };
				const x = node.appendChild(el("button", s.thumbRemove));
				x.type = "button";
				x.setAttribute("aria-label", `Remove ${name}`);
				x.title = "Remove";
				x.append(icon("cross"));
				x.addEventListener("click", () => {
					remove(item);
					input.focus();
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
		input.focus();
	});

	return {
		count: () => items.length,
		async take() {
			const taken = items;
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
