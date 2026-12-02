// WebSocket to the server, authenticated with the token from the page URL; reconnects with backoff.

import type { ClientMessage } from "../../src/types.ts";
import { $ } from "./dom.ts";
import type { ServerMessage } from "./store.ts";

export const token = new URLSearchParams(location.search).get("token");
let ws: WebSocket | undefined;
let retries = 0;

export const isOnline = () => ws?.readyState === WebSocket.OPEN;

let flashTimer: ReturnType<typeof setTimeout> | undefined;
export function flash(text: string) {
	$("flash").textContent = text;
	clearTimeout(flashTimer);
	flashTimer = setTimeout(() => ($("flash").textContent = ""), 6000);
}

export function send(msg: ClientMessage) {
	if (!isOnline()) return flash("Not connected.");
	ws!.send(JSON.stringify(msg));
}

export interface ConnectionHandlers {
	message: (m: ServerMessage) => void;
	open: () => void;
	close: () => void;
}

export function connect(h: ConnectionHandlers) {
	ws = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(token ?? "")}`);
	ws.onopen = () => {
		retries = 0;
		$("conn").textContent = "";
		h.open();
	};
	ws.onmessage = (m) => h.message(JSON.parse(m.data));
	ws.onclose = () => {
		$("conn").textContent = "Reconnecting…";
		h.close();
		setTimeout(() => connect(h), Math.min(5000, 500 * 2 ** retries++));
	};
}
