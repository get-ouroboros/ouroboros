// The folder picker: choose a folder inside the workspace root to start a session in.
// The data helpers (labels, grouping, listing folders) are in the client package.

import type { DirListing } from "@get-ouroboros/ouroboros-protocol";
import { dropPendingDraft, listDirs, send, workspaceLabel } from "@get-ouroboros/ouroboros-client";
import { el, icon, ui } from "./dom.ts";
import s from "./workspaces.module.css";

let dialog: HTMLDialogElement | undefined;
let sub: HTMLParagraphElement;
let crumbs: HTMLElement;
let list: HTMLUListElement;
let note: HTMLParagraphElement;
let error: HTMLParagraphElement;
let start: HTMLButtonElement;
let current: DirListing | undefined;
/** Bumped per load and on close, so only the latest reply while open is rendered. */
let seq = 0;

function build(): HTMLDialogElement {
	const d = el("dialog", ui.dialog);
	d.setAttribute("aria-labelledby", "folder-title");
	const h = el("h2", null, "Open folder");
	h.id = "folder-title";
	sub = el("p", s.sub);
	crumbs = el("nav", s.crumbs);
	crumbs.setAttribute("aria-label", "Folder path");
	list = el("ul", s.list);
	note = el("p", s.note);
	error = el("p", s.error);
	error.setAttribute("role", "status");
	const actions = el("div", s.actions);
	const cancel = actions.appendChild(el("button", ui.ghost, "Cancel"));
	cancel.type = "button";
	cancel.addEventListener("click", () => d.close());
	start = actions.appendChild(el("button", ui.primary, "Start session here"));
	start.type = "button";
	start.addEventListener("click", () => {
		if (!current) return;
		dropPendingDraft();
		send({ type: "newSession", cwd: current.path });
		d.close();
	});
	d.addEventListener("close", () => seq++);
	d.append(h, sub, crumbs, list, note, error, actions);
	document.body.append(d);
	return d;
}

function render(l: DirListing) {
	current = l;
	start.disabled = false;
	const segments = l.path.split("/").filter(Boolean);
	const rootCrumb = el("button", s.crumb, workspaceLabel(l.root, l.root));
	rootCrumb.type = "button";
	rootCrumb.addEventListener("click", () => void load(""));
	const parts: HTMLElement[] = [rootCrumb];
	segments.forEach((seg, i) => {
		const b = el("button", s.crumb, seg);
		b.type = "button";
		const target = segments.slice(0, i + 1).join("/");
		b.addEventListener("click", () => void load(target));
		parts.push(el("span", s.sep, "/"), b);
	});
	parts.at(-1)!.setAttribute("aria-current", "location");
	crumbs.replaceChildren(...parts);
	if (!l.dirs.length) list.replaceChildren(el("li", s.empty, "No subfolders."));
	else
		list.replaceChildren(
			...l.dirs.map((name) => {
				const li = el("li");
				const b = li.appendChild(el("button", s.dir));
				b.type = "button";
				b.append(icon("folder"), el("span", s.dirName, name));
				b.addEventListener("click", () => void load(l.path ? `${l.path}/${name}` : name));
				return li;
			}),
		);
	note.textContent = l.truncated ? "Showing the first 500 folders." : "";
	note.hidden = !l.truncated;
}

async function load(path: string) {
	const mine = ++seq;
	try {
		const reply = await listDirs(path);
		if (mine !== seq) return;
		error.textContent = "";
		error.hidden = true;
		render(reply);
	} catch (e) {
		if (mine !== seq) return;
		error.textContent = e instanceof Error ? e.message : String(e);
		error.hidden = false;
	}
}

/** Opens the folder picker at the root; "Start session here" starts a session in the folder on show. */
export function openFolderDialog(rootPath: string) {
	dialog ??= build();
	sub.textContent = `Start a session in a folder inside ${workspaceLabel(rootPath, rootPath)}.`;
	current = undefined;
	start.disabled = true;
	crumbs.replaceChildren();
	list.replaceChildren();
	note.hidden = true;
	error.textContent = "";
	error.hidden = true;
	dialog.showModal();
	void load("");
}
