// Geometry of the side chat's floating window, kept free of the DOM so it can be tested.

export interface Rect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface Size {
	width: number;
	height: number;
}

/** How much of the title bar stays on screen horizontally. */
export const GRAB = 120;
/** The width of the window collapsed to its title bar. */
export const BAR_WIDTH = 280;
/** The expanded window's smallest size; matches .drawer's min-width and min-height. */
export const MIN_SIZE: Size = { width: 260, height: 180 };

/** Where a window of this box keeps its title bar on screen. */
export function clampPos(r: Rect, viewport: Size): { left: number; top: number } {
	return {
		left: Math.min(Math.max(r.left, 8 - r.width + GRAB), viewport.width - GRAB),
		top: Math.min(Math.max(r.top, 8), viewport.height - 44),
	};
}

/** The box as inline-style values. */
export function rectPx(r: Rect) {
	return { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` };
}

/** `v` within `min`..`max`; `min` wins when they cross, as in CSS. */
function fit(v: number, min: number, max: number) {
	return Math.max(min, Math.min(v, max));
}

/**
 * Where the window goes when it collapses to a `barHeight`-tall title bar, or expands back to `restore`.
 * The size stays within the CSS bounds (min-width beats max-width, as in CSS), the right edge stays put
 * so the buttons don't move, and the title bar stays on screen.
 */
export function foldTarget(from: Rect, minimized: boolean, o: { restore?: Size; barHeight: number; viewport: Size }): Rect {
	const width = fit(minimized ? BAR_WIDTH : (o.restore?.width ?? from.width), MIN_SIZE.width, o.viewport.width - 16);
	const height = minimized ? o.barHeight : fit(o.restore?.height ?? from.height, MIN_SIZE.height, o.viewport.height - 16);
	const to = { left: from.left + from.width - width, top: from.top, width, height };
	return { ...to, ...clampPos(to, o.viewport) };
}
