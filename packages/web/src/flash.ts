// The transient notice line in the page header (`#flash`).

import { $ } from "./dom.ts";

let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Shows `text` in the header's notice line for six seconds (a later one replaces it and restarts the timer). */
export function flash(text: string) {
	$("flash").textContent = text;
	clearTimeout(flashTimer);
	flashTimer = setTimeout(() => ($("flash").textContent = ""), 6000);
}
