// In-app replacement for window.confirm() on destructive actions. Resolves true only on the confirm button or
// Cmd+Enter (Ctrl+Enter off the Mac); Escape, Cancel or anything else that closes the dialog resolves false.

import s from "./confirm.module.css";
import { confirmKeys } from "./confirmKeys.ts";
import { el, ui } from "./dom.ts";

const KEYS = confirmKeys(navigator.platform);

/** A button label followed by its shortcut, shown as a key hint (hidden from screen readers, which get aria-keyshortcuts). */
function button(cls: string, label: string, hint: string, keys: string) {
	const b = el("button", cls);
	b.type = "button";
	const k = el("kbd", s.key, hint);
	k.setAttribute("aria-hidden", "true");
	b.append(label, k);
	b.setAttribute("aria-keyshortcuts", keys);
	return b;
}

export function confirmDialog({ title, body, confirmLabel }: { title: string; body: string; confirmLabel: string }): Promise<boolean> {
	const d = el("dialog", `${ui.dialog} ${s.box}`);
	d.setAttribute("role", "alertdialog");
	d.setAttribute("aria-labelledby", "confirm-title");
	d.setAttribute("aria-describedby", "confirm-body");
	const h = el("h2", null, title);
	h.id = "confirm-title";
	const p = el("p", s.body, body);
	p.id = "confirm-body";
	const actions = el("div", s.actions);
	// Cancel comes first so showModal() focuses it and a stray Enter doesn't confirm.
	const cancel = actions.appendChild(button(ui.ghost, "Cancel", "Esc", "Escape"));
	cancel.addEventListener("click", () => d.close());
	const ok = actions.appendChild(button(s.danger, confirmLabel, KEYS.okHint, KEYS.okKeys));
	ok.addEventListener("click", () => d.close("ok"));
	// On the document, not the dialog: a click on its text or the backdrop moves focus to the body, outside it. In the
	// capture phase, so it runs before anything else, and so it misses the composer's Cmd+Enter that may be opening
	// this dialog right now ("/exit"), whose capture phase has already passed. Escape is handled here too rather than
	// left to the dialog, which Chrome skips when it fires twice without a click or key press in between.
	const onKey = (ev: KeyboardEvent) => {
		const action = d.open ? KEYS.keyDown(ev) : undefined;
		if (!action) return;
		ev.preventDefault();
		ev.stopPropagation();
		if (action === "ok") d.close("ok");
		else if (action === "cancel") d.close();
	};
	document.addEventListener("keydown", onKey, true);
	d.append(h, p, actions);
	document.body.append(d);
	return new Promise((resolve) => {
		d.addEventListener("close", () => {
			document.removeEventListener("keydown", onKey, true);
			resolve(d.returnValue === "ok");
			d.remove();
		});
		d.showModal();
	});
}
