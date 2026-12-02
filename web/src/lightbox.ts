// Full-size view of a transcript image. Imported on first use, so it (and its CSS) is a separate chunk.

import s from "./lightbox.module.css";

let dialog: HTMLDialogElement | undefined;

export function openImage(src: string, alt: string) {
	if (!dialog) {
		dialog = document.body.appendChild(document.createElement("dialog"));
		dialog.className = s.box;
		dialog.setAttribute("aria-label", "Image");
		dialog.append(document.createElement("img"));
		// Any click closes it; Escape closes a modal dialog by default.
		dialog.addEventListener("click", () => dialog!.close());
	}
	const img = dialog.querySelector("img")!;
	img.src = src;
	img.alt = alt;
	dialog.showModal();
}
