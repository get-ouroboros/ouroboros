// Web UI entry: wires the connection to the store and the views.

// Global tokens and reset first, so component modules (imported below) come after them in the cascade.
import "./global.css";
import { guardPageDrops } from "./attachments.ts";
import { connect, flash, isOnline, send, token } from "./connection.ts";
import { $ } from "./dom.ts";
import { initLayout, renderLayout } from "./layout.ts";
import { createPanes, panes, renderPanes } from "./panes.ts";
import { ROLES, type ServerMessage, store } from "./store.ts";
import { clearPane, renderEvent, setReplaying } from "./transcript.ts";

function renderState() {
	const state = store.state;
	const online = isOnline() && !!state;
	document.body.classList.toggle("offline", !online);
	renderPanes();
	renderLayout();
	if (!state) return;
	$("cwd").textContent = state.cwd;
	$("cwd").title = `Working directory${state.yolo ? " (permission prompts are off)" : ""}`;
}

function handle(m: ServerMessage) {
	switch (m.type) {
		case "state":
			store.state = m.state;
			renderState();
			break;
		case "replay":
			for (const r of ROLES) clearPane(panes[r]);
			setReplaying(true);
			try {
				m.events.forEach(handle);
			} finally {
				setReplaying(false);
			}
			break;
		case "models":
			store.models = m.models;
			renderState();
			break;
		case "rejected":
			flash(m.message);
			renderState();
			break;
		default:
			renderEvent(m);
	}
}

createPanes(renderState);
guardPageDrops();
initLayout();
renderState();

if (token) {
	connect({
		message: handle,
		open: () => {
			send({ type: "listModels" });
		},
		close: renderState,
	});
} else {
	document.body.classList.add("offline");
	$("conn").textContent = "Open the URL printed in the terminal; it includes the access token.";
}
