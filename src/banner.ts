// Startup banner: an Ouroboros, the snake that eats its own tail, in the richest colors this
// terminal supports.

import { renderUnicodeCompact } from "uqr";

// The Ouroboros every color variant shares: the snake is rasterized into a square grid of
// pixels, and each variant's painter colors them for what its terminal can show. Two pixels
// stack in each character cell (the upper half block "▀"), so pixels come out square.

type Part = "body" | "head" | "eye" | "shine";

interface Pixel {
	part: Part;
	/** Position along the snake: 0 at the neck, 1 at the tail tip. */
	s: number;
	/** Diffuse lighting from the top left: 0.3 in shadow, 1 fully lit. */
	light: number;
	/** Alternate diagonal rows of scales. */
	stripe: boolean;
	/** The inner side of the ring, where the pale belly shows. */
	belly: boolean;
}

type Grid = (Pixel | null)[][];

interface Painter {
	/** SGR parameters that color a pixel as the foreground, e.g. "38;5;34"; "" for none. */
	fg(p: Pixel): string;
	/** The same color as a background, e.g. "48;5;34". */
	bg(p: Pixel): string;
	/** The caption in the middle of the ring, styled and ending in a reset. */
	caption(text: string): string;
	/** Whether to draw the pixel at all; without colors the eye is left as a hole. */
	shows?(p: Pixel): boolean;
}

const DEFAULT_SIZE = 46;
const MIN_SIZE = 24;
const TAU = Math.PI * 2;
const LIGHT = normalize([-0.45, -0.65, 0.75]);

/** Rasterize the snake into a size × size grid; size is the width in columns. */
function rasterize(size: number): Grid {
	const k = size / DEFAULT_SIZE;
	const c = (size - 1) / 2;
	const R = 15.5 * k; // radius of the ring's centerline
	const hMax = 4.2 * k; // body half-thickness at the neck…
	const hMin = 1.5 * k; // …thinning to the tail tip
	const headLen = 15 * k; // measured along the ring
	const headWide = 1.45 * hMax;
	const mouthDepth = 6 * k;
	const mouthStart = headLen - mouthDepth;
	// The head sits at the top, facing counterclockwise; the body runs clockwise from the neck
	// all the way round, and its tail ends inside the open mouth.
	const neck = -Math.PI / 2 + headLen / R / 2;
	const tailTip = TAU - (mouthStart + 0.2 * mouthDepth) / R;
	const scaleLen = Math.max(2.5, 3.2 * k);

	const eyeAngle = neck - (0.62 * headLen) / R;
	const eyeX = c + (R + 0.4 * headWide) * Math.cos(eyeAngle);
	const eyeY = c + (R + 0.4 * headWide) * Math.sin(eyeAngle);
	const eyeR = Math.max(0.8, 1.3 * k);
	const shineX = Math.round(eyeX - 0.4 * eyeR);
	const shineY = Math.round(eyeY - 0.4 * eyeR);

	const grid: Grid = [];
	for (let y = 0; y < size; y++) {
		const row: (Pixel | null)[] = [];
		for (let x = 0; x < size; x++) {
			const a = Math.atan2(y - c, x - c);
			const v = Math.hypot(x - c, y - c) - R; // > 0 outside the centerline

			if (Math.hypot(x - eyeX, y - eyeY) <= eyeR) {
				const shine = eyeR >= 1 && x === shineX && y === shineY;
				row.push({ part: shine ? "shine" : "eye", s: 0, light: 1, stripe: false, belly: false });
				continue;
			}

			const u = mod(neck - a, TAU) * (R + v); // distance ahead of the neck, toward the snout
			if (u <= headLen) {
				const w = headWidth(u / headLen, hMax, headWide);
				const inMouth = u > mouthStart && Math.abs(v) < (u - mouthStart) * 1.4;
				if (Math.abs(v) <= w && !inMouth) {
					row.push({ part: "head", s: 0, light: shade(v / w, a), stripe: false, belly: false });
					continue;
				}
			}

			const phi = mod(a - neck, TAU); // angle travelled from the neck toward the tail
			if (phi <= tailTip) {
				const t = phi / tailTip;
				const h = (hMax + (hMin - hMax) * t) * Math.sqrt(Math.min(1, ((tailTip - phi) * R) / hMin));
				if (Math.abs(v) <= h) {
					const vn = v / h;
					row.push({
						part: "body",
						s: t,
						light: shade(vn, a),
						stripe: mod(Math.floor((phi * R) / scaleLen + vn * 1.1), 2) === 0,
						belly: vn < -0.45,
					});
					continue;
				}
			}
			row.push(null);
		}
		grid.push(row);
	}
	return grid;
}

/** Render the snake with a painter into lines of text, the caption inside the ring. */
function render(painter: Painter, size = DEFAULT_SIZE, caption = "ouroboros"): string {
	size = Math.max(MIN_SIZE, size - (size % 2));
	const grid = rasterize(size);
	const shown = (p: Pixel | null | undefined): Pixel | null =>
		p && (painter.shows?.(p) ?? true) ? p : null;
	const captionRow = Math.floor(size / 4);
	const captionCol = Math.round((size - caption.length) / 2);

	const lines: string[] = [];
	for (let row = 0; row < size / 2; row++) {
		let line = "  ";
		let sgr = "";
		const set = (next: string) => {
			if (next !== sgr) line += `\x1b[0${next ? `;${next}` : ""}m`;
			sgr = next;
		};
		for (let col = 0; col < size; col++) {
			if (row === captionRow && col === captionCol && caption) {
				set("");
				line += painter.caption(caption);
				col += caption.length - 1;
				continue;
			}
			const top = shown(grid[row * 2]![col]);
			const bottom = shown(grid[row * 2 + 1]![col]);
			if (!top && !bottom) {
				set("");
				line += " ";
			} else if (top && !bottom) {
				set(painter.fg(top));
				line += "▀";
			} else if (!top && bottom) {
				set(painter.fg(bottom));
				line += "▄";
			} else if (painter.fg(top!) === painter.fg(bottom!)) {
				set(painter.fg(top!));
				line += "█";
			} else {
				set(`${painter.fg(top!)};${painter.bg(bottom!)}`);
				line += "▀";
			}
		}
		set("");
		lines.push(line.trimEnd());
	}
	while (lines.at(-1) === "") lines.pop();
	while (lines[0] === "") lines.shift();
	return lines.join("\n");
}

/** Half-width of the head along its length t (0 at the neck, 1 at the snout). */
function headWidth(t: number, neck: number, widest: number): number {
	if (t < 0.55) return neck + (widest - neck) * Math.sin((Math.PI / 2) * (t / 0.55));
	return widest * Math.sqrt(Math.max(0, 1 - ((t - 0.55) / 0.45) ** 2));
}

/** Light a tube: vn is the signed offset across it (-1 inner edge, 1 outer edge), a the angle round the ring. */
function shade(vn: number, a: number): number {
	vn = Math.max(-1, Math.min(1, vn));
	const n = [vn * Math.cos(a), vn * Math.sin(a), Math.sqrt(1 - vn * vn)];
	const d = n[0]! * LIGHT[0]! + n[1]! * LIGHT[1]! + n[2]! * LIGHT[2]!;
	return 0.3 + 0.7 * Math.max(0, d);
}

function normalize(v: number[]): number[] {
	const len = Math.hypot(...v);
	return v.map((x) => x / len);
}

function mod(n: number, m: number): number {
	return ((n % m) + m) % m;
}

// The full-color palette: jade at the head shading to gold at the tail, with a pale belly,
// darker scale rows and a red eye. The truecolor variant prints it as is; 256 rounds it.

type RGB = [number, number, number];

const STOPS: RGB[] = [
	[20, 150, 100], // jade, at the neck
	[90, 170, 50], // leaf
	[235, 185, 40], // gold, at the tail
];
const BELLY: RGB = [240, 225, 170];
const EYE: RGB = [225, 40, 30];
const SHINE: RGB = [255, 255, 240];

function rgb(p: Pixel): RGB {
	if (p.part === "eye") return EYE;
	if (p.part === "shine") return SHINE;
	let color = along(p.s);
	if (p.belly) color = mix(color, BELLY, 0.55);
	const tone = (p.stripe ? 0.72 : 1) * Math.min(1, p.light * 1.1);
	return color.map((x) => Math.round(Math.min(255, x * tone))) as RGB;
}

/** The body's color at a point t from 0 (neck) to 1 (tail), in whole channel values. */
function along(t: number): RGB {
	const scaled = Math.max(0, Math.min(1, t)) * (STOPS.length - 1);
	const i = Math.min(STOPS.length - 2, Math.floor(scaled));
	return mix(STOPS[i]!, STOPS[i + 1]!, scaled - i).map(Math.round) as RGB;
}

function mix(a: RGB, b: RGB, t: number): RGB {
	return a.map((x, i) => x + (b[i]! - x) * t) as RGB;
}

// Painters, richest first. The truecolor and 256-color ones print the full-color palette,
// differing only in how a color becomes SGR parameters.

/** A painter that colors pixels from the palette; spec turns a color into e.g. "2;r;g;b". */
function rgbPainter(spec: (c: RGB) => string): Painter {
	return {
		fg: (p) => `38;${spec(rgb(p))}`,
		bg: (p) => `48;${spec(rgb(p))}`,
		caption: (text) =>
			[...text].map((ch, i) => `\x1b[1;38;${spec(along(i / (text.length - 1)))}m${ch}`).join("") + "\x1b[0m",
	};
}

const truecolor = rgbPainter(([r, g, b]) => `2;${r};${g};${b}`);

// The xterm 256-color palette: each color rounded to the nearest entry of the 6×6×6 color
// cube or the gray ramp.
const ansi256 = rgbPainter((c) => `5;${nearest256(c)}`);

const CUBE = [0, 95, 135, 175, 215, 255];

/** The xterm-256 index closest to a color. */
function nearest256([r, g, b]: RGB): number {
	const level = (x: number) => CUBE.reduce((best, v, i) => (Math.abs(v - x) < Math.abs(CUBE[best]! - x) ? i : best), 0);
	const [ri, gi, bi] = [level(r), level(g), level(b)];
	const cube = 16 + 36 * ri + 6 * gi + bi;
	const cubeDist = (CUBE[ri]! - r) ** 2 + (CUBE[gi]! - g) ** 2 + (CUBE[bi]! - b) ** 2;
	// The gray ramp is finer than the cube, but only near-neutral colors may use it: a dark,
	// muted green is nearer some gray than any cube entry, and the snake would turn ashen.
	if (Math.max(r, g, b) - Math.min(r, g, b) > 24) return cube;
	const step = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
	const gray = 8 + 10 * step;
	const grayDist = (gray - r) ** 2 + (gray - g) ** 2 + (gray - b) ** 2;
	return grayDist < cubeDist ? 232 + step : cube;
}
// The Ouroboros in the 16 basic ANSI colors. These are named colors that the terminal's own
// theme defines, so the snake takes on whatever green, yellow and red the theme has.

const GREEN = 32;
const YELLOW = 33;
const BRIGHT_RED = 91;
const BRIGHT_GREEN = 92;
const BRIGHT_YELLOW = 93;
const BRIGHT_WHITE = 97;

/** The foreground SGR code for a pixel; add 10 for the background. */
function code(p: Pixel): number {
	if (p.part === "eye") return BRIGHT_RED;
	if (p.part === "shine") return BRIGHT_WHITE;
	const gold = p.s > 0.7; // the last stretch of tail turns gold, as in the full-color palette
	if (p.belly) return gold ? BRIGHT_YELLOW : YELLOW;
	const dark = p.stripe || p.light < 0.45;
	if (gold) return dark ? YELLOW : BRIGHT_YELLOW;
	return dark ? GREEN : BRIGHT_GREEN;
}

const ansi16: Painter = {
	fg: (p) => `${code(p)}`,
	bg: (p) => `${code(p) + 10}`,
	caption: (text) => `\x1b[1;${BRIGHT_YELLOW}m${text}\x1b[0m`,
};

// The Ouroboros without color, for NO_COLOR, FORCE_COLOR=0 or TERM=dumb:
// block characters only, no escape sequences, with the eye left as a hole.

const mono: Painter = {
	fg: () => "",
	bg: () => "",
	caption: (text) => text,
	shows: (p) => p.part !== "eye" && p.part !== "shine",
};

// Detection follows the usual conventions, strongest first: NO_COLOR turns color off;
// FORCE_COLOR=0..3 picks a level; TERM=dumb gets none; COLORTERM=truecolor|24bit, or a
// terminal known for it, gets 24-bit; a TERM ending in 256color gets 256; any other terminal
// gets the 16 basic colors.

const TRUECOLOR_TERMINALS = new Set(["iTerm.app", "WezTerm", "ghostty", "vscode", "Hyper", "Tabby"]);

function detectColors(): Painter {
	const env = process.env;
	if (env.NO_COLOR) return mono;
	const force = env.FORCE_COLOR;
	if (force !== undefined) {
		if (force === "0" || force === "false") return mono;
		if (force === "2") return ansi256;
		if (force === "3") return truecolor;
		return ansi16;
	}
	const term = (env.TERM ?? "").toLowerCase();
	if (term === "dumb") return mono;
	const colorterm = (env.COLORTERM ?? "").toLowerCase();
	if (colorterm === "truecolor" || colorterm === "24bit") return truecolor;
	if (TRUECOLOR_TERMINALS.has(env.TERM_PROGRAM ?? "") || env.WT_SESSION) return truecolor;
	if (term.includes("256")) return ansi256;
	return ansi16;
}

/** Print the banner to stdout, but only on a terminal, sized to fit its width. */
export function printBanner(): void {
	if (!process.stdout.isTTY) return;
	const size = Math.min(DEFAULT_SIZE, (process.stdout.columns ?? 80) - 4);
	console.log(`${render(detectColors(), size)}\n`);
}

/**
 * A QR code of the URL as half-block text, or undefined when stdout is not a terminal or the code would not fit.
 * Blocks are the code's light modules; with colors on, it is pinned to white on black so the terminal theme can't invert it.
 */
export function qrCode(url: string): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	const lines = renderUnicodeCompact(url, { ecc: "L", border: 2 }).split("\n");
	if ((lines[0]?.length ?? 0) > (process.stdout.columns || 80) - 4) return undefined;
	if (detectColors() === mono) return lines.join("\n");
	return lines.map((l) => `\x1b[97;40m${l}\x1b[0m`).join("\n");
}

/** The key presses the terminal handles: none (stdin is not a terminal), or r/b/c, plus R (reload) in a source checkout. */
export type Keys = false | { reload: boolean };

/** The "running" lines printed once the server is up: the version, the working directory and the URL to open, plus the phone URL and its QR code with `ouroboros rc`. */
export function formatRunning(cwd: string, url: string, version: string, keys: Keys, remote?: { url: string; qr?: string }): string {
	const style = styler(process.stdout);
	const home = process.env.HOME;
	const dir = home && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
	return [
		`  ${style("1;32", "●")} ${style("1", "ouroboros is running")} ${style("2", `v${version}`)}`,
		"",
		`  ${label("Directory")}${style("1", dir)}`,
		`  ${label("Open")}${style("1;4;36", url)}`,
		...(remote ? [formatRemote(remote, keys)] : ["", keyHint(keys, false)]),
	].join("\n");
}

/** The phone URL, its QR code and the key hint: the tail of the "running" lines, also printed alone when remote
 *  control is turned on after startup (r or /rc), so the version, directory and URL are not repeated. */
export function formatRemote(remote: { url: string; qr?: string }, keys: Keys): string {
	const style = styler(process.stdout);
	return [
		`  ${label("Phone")}${style("1;4;36", remote.url)}`,
		"",
		...(remote.qr ? remote.qr.split("\n").map((l) => `  ${l}`) : []),
		`  ${style("2", "Scan the code, or open the Phone URL on a device in your tailnet.")}`,
		"",
		keyHint(keys, true),
	].join("\n");
}

const label = (text: string) => styler(process.stdout)("2", text.padEnd(10));
const keyHint = (keys: Keys, remote: boolean) =>
	`  ${styler(process.stdout)("2", keys ? `Press ${remote ? "" : "r for remote control, "}${keys.reload ? "R to reload, " : ""}b to open in browser, c to copy the URL, Ctrl+C to quit.` : "Press Ctrl+C to quit.")}`;

/** An SGR styler for a stream: plain text unless it is a terminal with colors on. */
function styler(stream: NodeJS.WriteStream): (sgr: string, text: string) => string {
	const color = stream.isTTY && detectColors() !== mono;
	return (sgr, text) => (color ? `\x1b[${sgr}m${text}\x1b[0m` : text);
}

const tagged = (sgr: string, tag: string, msg: string) => `${styler(process.stderr)(sgr, tag)} ${msg}`;
/** Print an error to stderr with a red "error" tag. */
export const printError = (msg: string) => console.error(tagged("1;31", "✖ error", msg));
/** Print a warning to stderr with a yellow "warning" tag. */
export const printWarning = (msg: string) => console.warn(tagged("1;33", "▲ warning", msg));
/** A dim status line on stdout, e.g. "Shutting down…". */
export const printStatus = (msg: string) => console.log(`  ${styler(process.stdout)("2", msg)}`);
/** The resume hint: how to continue workspace `id` (`count` sessions), with the command in bold. */
export const printResumeCommand = (id: string, count: number) => {
	const style = styler(process.stdout);
	console.log(`  ${style("2", `To resume this ${count > 1 ? "workspace" : "session"}:`)} ${style("1;36", `ouroboros --resume ${id}`)}`);
};

/** The help text with section headings in bold and commands and flags in cyan. */
export function formatHelp(help: string): string {
	const style = styler(process.stdout);
	return help
		.replace(/^(Usage|Commands|Options):/gm, (h) => style("1", h))
		.replace(/^(  )(\S.*?)(?=  )/gm, (_, pad: string, flag: string) => pad + style("36", flag));
}
