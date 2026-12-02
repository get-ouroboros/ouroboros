// Tiny DOM helpers. Model output is only ever set as textContent.

import ui from "./controls.module.css";

/** Shared control classes: ghost, primary, round, mono, spacer. */
export { ui };

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, text?: string | null): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

const SVG = "http://www.w3.org/2000/svg";
const ICONS = {
	check: "M3.5 8.5l3 3 6-7",
	cross: "M4 4l8 8M12 4l-8 8",
	send: "M8 13V3.5M3.5 7.5L8 3l4.5 4.5",
	stop: "M4.5 4.5h7v7h-7z",
	loop: "M3 8a5 5 0 0 1 8.6-3.5L13 6M13 2.5V6H9.5M13 8a5 5 0 0 1-8.6 3.5L3 10M3 13.5V10h3.5",
	plan: "M5 3.5h7.5M5 8h7.5M5 12.5h7.5M2.5 3.5h.01M2.5 8h.01M2.5 12.5h.01",
	copy: "M5.5 5.5V3.5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2M3.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z",
	edit: "M10.5 3l2.5 2.5L6 12.5H3.5V10z",
	sidebar: "M2.5 3.5h11v9h-11zM6.5 3.5v9",
	more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
	clip: "M12.5 7.5l-4.9 4.9a2.8 2.8 0 0 1-4-4l5.3-5.3a1.9 1.9 0 0 1 2.7 2.7L6.4 11a.95.95 0 0 1-1.35-1.35L9.5 5.2",
};
export type IconName = keyof typeof ICONS;

export function icon(name: IconName): SVGSVGElement {
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 16 16");
	svg.setAttribute("aria-hidden", "true");
	svg.classList.add(ui.icon);
	if (name === "stop") svg.classList.add(ui.solid);
	const path = svg.appendChild(document.createElementNS(SVG, "path"));
	path.setAttribute("d", ICONS[name]);
	return svg;
}

export const money = (n?: number) => (n == null ? "" : `$${n.toFixed(n < 1 ? 4 : 2)}`);
export const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
