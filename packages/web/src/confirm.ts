// In-app replacement for window.confirm() on destructive actions. Resolves true only on the confirm button.

import s from "./confirm.module.css";
import { el, ui } from "./dom.ts";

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
	const cancel = actions.appendChild(el("button", ui.ghost, "Cancel"));
	cancel.type = "button";
	cancel.addEventListener("click", () => d.close());
	const ok = actions.appendChild(el("button", s.danger, confirmLabel));
	ok.type = "button";
	ok.addEventListener("click", () => d.close("ok"));
	d.append(h, p, actions);
	document.body.append(d);
	return new Promise((resolve) => {
		d.addEventListener("close", () => {
			resolve(d.returnValue === "ok");
			d.remove();
		});
		d.showModal();
	});
}
