import { isTaskStopTool } from "@get-ouroboros/ouroboros-protocol";
import { icon, spinner } from "./dom.ts";

const SVG = "http://www.w3.org/2000/svg";

const WRENCH = "M10.2 2.4a3.5 3.5 0 0 0-4.3 4.6L2.6 10.3a1.4 1.4 0 0 0 2 2L7.9 9a3.5 3.5 0 0 0 4.6-4.3l-2 2-1.6-.4-.4-1.6 1.7-2.3Z";
const PATHS = {
	terminal: "M2.5 4.5 6 8l-3.5 3.5M7.5 12h6",
	file: "M4 1.75h5l3 3v9.5H4ZM9 1.75v3h3",
	pencil: "M10.5 2.5l3 3L6 13l-3.5.5.5-3.5ZM9 4l3 3",
	search: "M2.5 7a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0-9 0ZM10.5 10.5 14 14",
	globe: "M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8ZM2 8h12M8 2c2 1.8 2.8 3.8 2.8 6S10 12.2 8 14c-2-1.8-2.8-3.8-2.8-6S6 3.8 8 2Z",
	checklist: "M2.5 4.2l1 1 1.8-2M7.5 4.2h6M2.5 9.2l1 1 1.8-2M7.5 9.2h6M7.5 13h6",
	clock: "M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8ZM8 4.5V8l2.2 1.5",
	people: "M6 7.5a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6ZM1.8 13c0-2.3 1.9-4 4.2-4s4.2 1.7 4.2 4M10.8 3.2a2.3 2.3 0 0 1 0 4.2M12 9.3c1.4.5 2.3 1.8 2.3 3.7",
	plug: "M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0ZM8 11v3",
	bell: "M4 11V7a4 4 0 0 1 8 0v4l1 1.5H3ZM6.5 14a1.5 1.5 0 0 0 3 0",
	stop: "M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8ZM6 5.8h4a.2.2 0 0 1 .2.2v4a.2.2 0 0 1-.2.2H6a.2.2 0 0 1-.2-.2V6a.2.2 0 0 1 .2-.2Z",
	wrench: WRENCH,
};
type Kind = keyof typeof PATHS;

/** Which glyph a tool gets, by its name (case-insensitive). */
export function toolIconKind(name: string): Kind {
	const n = name.toLowerCase();
	if (isTaskStopTool(n)) return "stop";
	if (n === "notify user" || n.endsWith("__notify_user")) return "bell";
	if (n.startsWith("mcp__")) return "plug";
	if (/^(bash|shell|run_command|powershell|exec|terminal)/.test(n)) return "terminal";
	if (/^(read|view_file|view|cat)/.test(n)) return "file";
	if (/^(edit|write|multiedit|notebookedit|replace|apply_patch|patch)/.test(n)) return "pencil";
	if (/^(grep|glob|search|find|ls$|list_dir)/.test(n)) return "search";
	if (/^(webfetch|websearch|fetch|web)/.test(n)) return "globe";
	if (/^(todo|task_?list)/.test(n)) return "checklist";
	if (/^(schedule|cron)/.test(n)) return "clock";
	if (/^(listagents|sendmessage|agent|task$)/.test(n)) return "people";
	return "wrench";
}

const cache = new Map<Kind, SVGSVGElement>();

/** A 16px stroke glyph for a tool; fresh element each call. */
export function toolIcon(name: string): SVGSVGElement {
	const kind = toolIconKind(name);
	let t = cache.get(kind);
	if (!t) {
		t = document.createElementNS(SVG, "svg");
		t.setAttribute("viewBox", "0 0 16 16");
		t.setAttribute("aria-hidden", "true");
		t.setAttribute("fill", "none");
		t.setAttribute("stroke", "currentColor");
		t.setAttribute("stroke-width", "1.4");
		t.setAttribute("stroke-linecap", "round");
		t.setAttribute("stroke-linejoin", "round");
		t.appendChild(document.createElementNS(SVG, "path")).setAttribute("d", PATHS[kind]);
		cache.set(kind, t);
	}
	return t.cloneNode(true) as SVGSVGElement;
}

/** The disclosure chevron at the end of a tool header. */
export function chevron(): SVGSVGElement {
	const s = document.createElementNS(SVG, "svg");
	s.setAttribute("viewBox", "0 0 12 12");
	s.setAttribute("aria-hidden", "true");
	s.setAttribute("fill", "none");
	s.setAttribute("stroke", "currentColor");
	s.setAttribute("stroke-width", "1.4");
	s.setAttribute("stroke-linecap", "round");
	s.setAttribute("stroke-linejoin", "round");
	s.appendChild(document.createElementNS(SVG, "path")).setAttribute("d", "M3.5 5.25 6 7.75l2.5-2.5");
	return s;
}

/** Solid status circle (14px) with a glyph that draws itself: a check, or "!". */
export function statusDot(kind: "check" | "fail", still: boolean): SVGSVGElement {
	const s = document.createElementNS(SVG, "svg") as SVGSVGElement;
	s.setAttribute("viewBox", "0 0 14 14");
	s.setAttribute("aria-hidden", "true");
	s.dataset.dot = kind;
	if (still) s.dataset.still = "";
	const c = s.appendChild(document.createElementNS(SVG, "circle"));
	c.setAttribute("cx", "7");
	c.setAttribute("cy", "7");
	c.setAttribute("r", "7");
	const p = s.appendChild(document.createElementNS(SVG, "path"));
	p.setAttribute("d", kind === "check" ? "M4.2 7.2 6.1 9.1 9.8 5" : "M7 3.8v3.6M7 10v.1");
	p.setAttribute("pathLength", "1");
	return s;
}

/** A stopped call's mark: a small square, quieter than the Stop button's. */
export const STOPPED_MARK = { d: "M5.5 5.5h5v5h-5z", solid: true };

/** A tool call's or task's status mark: a check or "!" dot (drawn in unless `still`), the stopped square, or a spinner. */
export function statusMark(status: string, still: boolean): SVGSVGElement {
	return status === "failed" ? statusDot("fail", still) : status === "completed" ? statusDot("check", still) : status === "stopped" ? icon(STOPPED_MARK) : spinner();
}
