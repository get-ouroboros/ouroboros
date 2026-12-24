// Loads the real page over a fake socket, feeds it a replayed history and then live events, and prints as JSON what
// onSessionEvent observed, with the messages the transcript held by then. Run in its own process by
// sessionEvents.test.ts.

import { plugin } from "bun";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Vite makes the CSS modules' class names; here each class is named after its key.
plugin({
	name: "css-modules",
	setup: (build) => void build.onLoad({ filter: /\.module\.css$/ }, () => ({ loader: "object", exports: { default: new Proxy({}, { get: (_t, k) => String(k) }) } })),
});

const html = await Bun.file(new URL("../../index.html", import.meta.url)).text();
GlobalRegistrator.register({ url: "http://localhost:3000/?token=t&session=s1" });
document.write(html.replace(/<script[\s\S]*?<\/script>/g, ""));

let socket: { onopen?: () => void; onmessage?: (m: { data: string }) => void } | undefined;
globalThis.WebSocket = class {
	readyState = 1;
	bufferedAmount = 0;
	constructor() {
		socket = this as typeof socket;
	}
	send() {}
	close() {}
} as unknown as typeof WebSocket;

const { onServerMessage, onSessionEvent } = await import("@get-ouroboros/ouroboros-client");
await import("../../src/main.ts");

const receive = (m: unknown) => socket!.onmessage!({ data: JSON.stringify(m) });
const reply = (turn: number, text: string) => [
	{ type: "turn-start", role: "builder", turn },
	{ type: "agent", role: "builder", turn, event: { type: "text", text } },
	{ type: "turn-end", role: "builder", turn, stopReason: "end_turn" },
];
/** The replies in the transcript (their text itself appears over the next animation frames). */
const messages = () => document.querySelectorAll("#panes .msg").length;

const seen: { type: string; turn?: number; messages: number }[] = [];
onSessionEvent((e) => seen.push({ type: e.type, ...("turn" in e && { turn: e.turn }), messages: messages() }));

const role = { kind: "claude", model: "opus", spec: "claude:opus", effortSupported: true };
const state = { cwd: "/tmp", yolo: false, busy: false, roles: { builder: role }, agents: [{ id: "builder", label: "Builder" }], features: {} };
socket!.onopen!();
receive({ type: "replay", sessionId: "s1", events: reply(1, "old reply") });
receive({ type: "state", state });
const replayed = { seen: seen.length, messages: messages() };
for (const e of reply(2, "live reply")) receive(e);
const live = seen.splice(0);
// An app's own message is not a session event; an event an app's handler took over still is.
receive({ type: "workspace" });
onServerMessage("workspace", () => {});
receive({ type: "workspace" });
onServerMessage("turn-start", () => {});
receive({ type: "turn-start", role: "builder", turn: 3 });
console.log(JSON.stringify({ replayed, live, after: seen.map((e) => e.type) }));
process.exit(0);
