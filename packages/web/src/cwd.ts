// The header's working directory (#cwd): shown on the user's own server, hidden on a hosted one.

import { $ } from "./dom.ts";

export interface CwdView { text: string; title: string; hidden: boolean }

/** What the header's working directory shows. `hosted` undefined means no sessions message has arrived yet: treated as hosted, so a hosted server's path never flashes up. */
export function cwdView(cwd: string, yolo: boolean | undefined, hosted: boolean | undefined): CwdView {
	if (hosted !== false) return { text: "", title: "", hidden: true };
	return { text: cwd, title: `Working directory${yolo ? " (permission prompts are off)" : ""}`, hidden: false };
}

export function renderCwd(cwd: string, yolo: boolean | undefined, hosted: boolean | undefined) {
	const v = cwdView(cwd, yolo, hosted);
	const el = $("cwd");
	el.textContent = v.text;
	el.title = v.title;
	el.hidden = v.hidden;
}
