// Tiny DOM helpers. Model output is only ever set as textContent.

import ui from "./controls.module.css";

/** Shared control classes: ghost, primary, round, mono, spacer. */
export { ui };

function addMissing(parent: HTMLElement, tag: string, id: string, attrs: Record<string, string> = {}) {
	if (document.getElementById(id)) return;
	const e = document.createElement(tag);
	e.id = id;
	for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
	parent.append(e);
}

/**
 * Creates the page shell an index.html may leave out: header#top (h1, #flash, #outdated, #conn, #cwd),
 * nav#sessions and main#panes. Elements already present are kept; idempotent.
 */
export function ensureShell() {
	const body = document.body;
	let top = document.getElementById("top");
	if (!top) {
		top = document.createElement("header");
		top.id = "top";
		body.prepend(top);
	}
	if (!top.querySelector("h1")) {
		const h1 = document.createElement("h1");
		h1.textContent = document.title || "Ouroboros";
		top.prepend(h1);
	}
	addMissing(top, "span", "flash", { role: "status" });
	addMissing(top, "span", "outdated", { role: "status", hidden: "" });
	addMissing(top, "span", "conn");
	addMissing(top, "span", "cwd", { title: "Working directory" });
	if (!document.getElementById("sessions")) {
		const nav = document.createElement("nav");
		nav.id = "sessions";
		nav.setAttribute("aria-label", "Sessions");
		top.after(nav);
	}
	if (!document.getElementById("panes")) {
		const main = document.createElement("main");
		main.id = "panes";
		document.getElementById("sessions")!.after(main);
	}
}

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
	plus: "M8 3.5v9M3.5 8h9",
	folder: "M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z",
	send: "M8 13V3.5M3.5 7.5L8 3l4.5 4.5",
	play: "M5 3.5v9l7-4.5z",
	prompt: "M3 4.5L6.5 8 3 11.5M8 11.5h5",
	stop: "M4.5 4.5h7v7h-7z",
	loop: "M3 8a5 5 0 0 1 8.6-3.5L13 6M13 2.5V6H9.5M13 8a5 5 0 0 1-8.6 3.5L3 10M3 13.5V10h3.5",
	copy: "M5.5 5.5V3.5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2M3.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z",
	edit: "M10.5 3l2.5 2.5L6 12.5H3.5V10z",
	sidebar: "M2.5 3.5h11v9h-11zM6.5 3.5v9",
	more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
	file: "M4 1.5h5l3.5 3.5v9.5H4zM9 1.5V5h3.5",
	clip: "M12.5 7.5l-4.9 4.9a2.8 2.8 0 0 1-4-4l5.3-5.3a1.9 1.9 0 0 1 2.7 2.7L6.4 11a.95.95 0 0 1-1.35-1.35L9.5 5.2",
};
export type IconName = keyof typeof ICONS;
/** A custom icon: SVG path data on the built-ins' 16x16 grid, stroked like them unless `solid` (filled, like "stop"). */
export interface IconPath {
	d: string;
	solid?: boolean;
}

/** An inline icon: a built-in name, or a custom path (`icon({ d: "M2 8h12" })`). */
export function icon(name: IconName | IconPath): SVGSVGElement {
	const custom = typeof name === "object" ? name : undefined;
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 16 16");
	svg.setAttribute("aria-hidden", "true");
	svg.classList.add(ui.icon);
	if (custom ? custom.solid : name === "stop") svg.classList.add(ui.solid);
	const path = svg.appendChild(document.createElementNS(SVG, "path"));
	path.setAttribute("d", custom ? custom.d : ICONS[name as IconName]);
	return svg;
}

/** An icon Copy button: writes `text` to the clipboard and shows a check (title "Copied") for a moment once it has. */
export function copyButton(cls: string, label: string, text: string | (() => string)): HTMLButtonElement {
	const copy = el("button", cls);
	copy.type = "button";
	copy.title = "Copy";
	copy.setAttribute("aria-label", label);
	copy.append(icon("copy"));
	let reset: ReturnType<typeof setTimeout> | undefined;
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(typeof text === "string" ? text : text()).then(
			() => {
				copy.replaceChildren(icon("check"));
				copy.title = "Copied";
				clearTimeout(reset);
				reset = setTimeout(() => {
					copy.replaceChildren(icon("copy"));
					copy.title = "Copy";
				}, 1200);
			},
			() => {},
		);
	});
	return copy;
}

/** Working mark: a small ouroboros, a snake chasing its tail around a faint ring. */
export function spinner(): SVGSVGElement {
	// Parsed once: a replay makes one per tool row.
	if (!spinnerTemplate) {
		const box = document.createElement("span");
		box.innerHTML = `<svg class="${ui.spin}" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-linecap="round"><circle cx="8" cy="8" r="5.5" stroke-width="1" style="stroke: var(--line)"/><circle cx="8" cy="8" r="5.5" stroke-width="1" opacity="0.45" pathLength="100" stroke-dasharray="30 70"/><circle cx="8" cy="8" r="5.5" stroke-width="1.8" pathLength="100" stroke-dasharray="56 44" stroke-dashoffset="-28"/><circle cx="11.68" cy="3.91" r="1.5" fill="currentColor" stroke="none"/></svg>`;
		spinnerTemplate = box.firstElementChild as SVGSVGElement;
	}
	return spinnerTemplate.cloneNode(true) as SVGSVGElement;
}
let spinnerTemplate: SVGSVGElement | undefined;

export const money = (n?: number) => (n == null ? "" : `$${n.toFixed(n < 1 ? 4 : 2)}`);
export const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/**
 * Focuses `target` unless the device is touch-first, where focus the user didn't ask for (a page load, a tab
 * switch, a drawer opening) would pop up the on-screen keyboard over the page. A tap on the field still focuses it.
 */
export function autoFocus(target: HTMLElement | null | undefined, options?: FocusOptions): void {
	// Touch-first devices (phones, tablets) open the on-screen keyboard when a text field takes focus.
	if (!target || (typeof matchMedia === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches)) return;
	target.focus(options);
}
