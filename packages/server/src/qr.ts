// A QR code of a URL as terminal text, so a phone can scan the page's URL (`server.remoteUrl`).

import { renderUnicodeCompact } from "uqr";

/** The part of a stream the QR code looks at; defaults to process.stdout. */
export interface QrStream {
	isTTY?: boolean;
	columns?: number;
}

function colorsOff(env: NodeJS.ProcessEnv): boolean {
	if (env.NO_COLOR) return true;
	const force = env.FORCE_COLOR;
	if (force !== undefined) return force === "0" || force === "false";
	return (env.TERM ?? "").toLowerCase() === "dumb";
}

/**
 * A QR code of the URL as half-block text, or undefined when the stream is not a terminal or the code would not fit.
 * Blocks are the code's light modules; with colors on, it is pinned to white on black so the terminal theme can't invert it.
 */
export function qrCode(url: string, stream: QrStream = process.stdout): string | undefined {
	if (!stream.isTTY) return undefined;
	const lines = renderUnicodeCompact(url, { ecc: "L", border: 2 }).split("\n");
	if ((lines[0]?.length ?? 0) > (stream.columns || 80) - 4) return undefined;
	if (colorsOff(process.env)) return lines.join("\n");
	return lines.map((l) => `\x1b[97;40m${l}\x1b[0m`).join("\n");
}
