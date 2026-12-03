// Image attachments for a composer: paperclip button, paste and drag-and-drop, thumbnails with remove buttons.

import { IMAGE_TYPES, type ImageAttachment, type ImageType, MAX_IMAGE_BYTES, MAX_IMAGES } from "@zolbooo/ouroboros-protocol";
import s from "./composer.module.css";
import { flash } from "./connection.ts";
import { el, icon, ui } from "./dom.ts";

export interface Attachments {
	count(): number;
	/** The attached images, read as base64; clears the composer's attachments. */
	take(): Promise<ImageAttachment[]>;
}

interface Item {
	url: string;
	node: HTMLElement;
	data: Promise<ImageAttachment>;
}

const MB = MAX_IMAGE_BYTES / 1024 / 1024;

function readBase64(file: File): Promise<ImageAttachment> {
	return new Promise((resolve, reject) => {
		const r = new FileReader();
		r.onload = () => resolve({ mimeType: file.type as ImageType, data: String(r.result).replace(/^data:[^,]*,/, "") });
		r.onerror = () => reject(new Error(`Could not read ${file.name || "the image"}.`));
		r.readAsDataURL(file);
	});
}

const hasFiles = (ev: DragEvent) => !!ev.dataTransfer?.types.includes("Files");

/**
 * Wire attachments into a composer form: thumbnails go before `input`, the attach button into `bar` at `before`.
 * Images dropped anywhere on `zone` (the whole chat pane, say) are attached; the form highlights while dragging.
 */
export function initAttachments(
	form: HTMLFormElement,
	input: HTMLTextAreaElement,
	bar: HTMLElement,
	before: Element | null,
	zone: HTMLElement = form,
): Attachments {
	let items: Item[] = [];
	const thumbs = el("div", s.thumbs);
	thumbs.hidden = true;
	input.before(thumbs);

	const picker = el("input");
	picker.type = "file";
	picker.accept = IMAGE_TYPES.join(",");
	picker.multiple = true;
	picker.hidden = true;
	const attach = el("button", `${ui.ghost} ${ui.round} ${s.attach}`);
	attach.type = "button";
	attach.title = `Attach images (PNG, JPEG, GIF or WebP, up to ${MB} MB each). You can also paste or drop them.`;
	attach.setAttribute("aria-label", "Attach images");
	attach.append(icon("clip"));
	bar.insertBefore(attach, before);
	bar.append(picker);
	attach.addEventListener("click", () => picker.click());
	picker.addEventListener("change", () => {
		add([...(picker.files ?? [])]);
		picker.value = "";
	});

	const remove = (item: Item) => {
		URL.revokeObjectURL(item.url);
		item.node.remove();
		items = items.filter((i) => i !== item);
		thumbs.hidden = !items.length;
	};

	function add(files: File[]) {
		const errors: string[] = [];
		for (const file of files) {
			const name = file.name || "Pasted image";
			if (!IMAGE_TYPES.includes(file.type as ImageType)) errors.push(`${name}: only PNG, JPEG, GIF and WebP images can be attached.`);
			else if (file.size > MAX_IMAGE_BYTES) errors.push(`${name} is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MB} MB.`);
			else if (items.length >= MAX_IMAGES) errors.push(`At most ${MAX_IMAGES} images per message.`);
			else {
				const url = URL.createObjectURL(file);
				const node = thumbs.appendChild(el("div", s.thumb));
				const img = node.appendChild(el("img"));
				img.src = url;
				img.alt = name;
				node.title = name;
				const x = node.appendChild(el("button", s.thumbRemove));
				x.type = "button";
				x.setAttribute("aria-label", `Remove ${name}`);
				x.title = "Remove";
				x.append(icon("cross"));
				const item: Item = { url, node, data: readBase64(file) };
				x.addEventListener("click", () => {
					remove(item);
					input.focus();
				});
				items.push(item);
			}
		}
		thumbs.hidden = !items.length;
		if (errors.length) flash([...new Set(errors)].join(" "));
	}

	input.addEventListener("paste", (ev) => {
		const files = [...(ev.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
		if (!files.length) return;
		// Copying an image from a page may also carry its URL as text; the image is what was meant.
		ev.preventDefault();
		add(files);
	});

	zone.addEventListener("dragover", (ev) => {
		if (!hasFiles(ev)) return;
		ev.preventDefault();
		ev.dataTransfer!.dropEffect = "copy";
		form.classList.add(s.dragging);
	});
	zone.addEventListener("dragleave", (ev) => {
		if (!zone.contains(ev.relatedTarget as Node | null)) form.classList.remove(s.dragging);
	});
	zone.addEventListener("drop", (ev) => {
		form.classList.remove(s.dragging);
		if (!hasFiles(ev)) return;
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
			return data;
		},
	};
}

/** A file dropped outside a chat pane would make the browser navigate to it. */
export function guardPageDrops() {
	for (const type of ["dragover", "drop"] as const) {
		window.addEventListener(type, (ev) => {
			if (hasFiles(ev)) ev.preventDefault();
		});
	}
}
