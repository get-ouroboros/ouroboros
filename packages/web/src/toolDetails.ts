// Readable rendering of a tool call's input and output for the expandable tool rows.

import { isReadTool } from "@zolbooo/ouroboros-protocol";
import { el } from "./dom.ts";
import s from "./toolDetails.module.css";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function block(label: string, text: string, cls?: "del" | "add" | "err"): HTMLElement {
	const box = el("div");
	box.append(el("div", s.label, label), el("pre", cls ? `${s.pre} ${s[cls]}` : s.pre, text));
	return box;
}

/** Bash command, Edit old/new strings and file paths are shown as such; everything else as pretty JSON. */
export function renderInput(input: unknown, name?: string): HTMLElement[] {
	// A Read row already shows its path, so only its output is worth expanding.
	if (input == null || isReadTool(name)) return [];
	if (!isObj(input)) return [block("Input", typeof input === "string" ? input : JSON.stringify(input, null, 2))];
	const out: HTMLElement[] = [];
	const rest: Obj = { ...input };
	const take = (k: string) => {
		const v = str(rest[k]);
		if (v !== undefined) delete rest[k];
		return v;
	};
	const description = take("description");
	if (description !== undefined) out.push(block("Description", description));
	const cmd = take("command");
	if (cmd !== undefined) out.push(block("Command", `$ ${cmd}`));
	const path = take("file_path") ?? take("path") ?? take("notebook_path");
	if (path !== undefined) out.push(block("File", path));
	const oldS = take("old_string");
	const newS = take("new_string");
	if (oldS !== undefined) out.push(block("Replace", oldS, "del"));
	if (newS !== undefined) out.push(block("With", newS, "add"));
	const content = take("content");
	if (content !== undefined) out.push(block("Content", content));
	const prompt = take("prompt");
	if (prompt !== undefined) out.push(block("Prompt", prompt));
	if (Object.keys(rest).length) out.push(block(out.length ? "Other input" : "Input", JSON.stringify(rest, null, 2)));
	return out;
}

export function renderDetails(input: unknown, output: string | undefined, failed: boolean, name?: string): HTMLElement[] {
	const parts = renderInput(input, name);
	if (output) parts.push(block(failed ? "Error" : "Output", output, failed ? "err" : undefined));
	if (!parts.length) parts.push(el("div", s.label, "No details reported."));
	return parts;
}
