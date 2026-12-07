// Parser for the text Claude's ListAgents tool returns, so the page can show it as a list. Pure; lenient about layout.

export const AGENT_STATUSES = ["busy", "running", "starting", "idle", "waiting", "paused", "completed", "failed", "stopped"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export type AgentListRow = { name: string; ref?: string; fields: string[]; status?: AgentStatus };
/** count: the header's own "(n)", else the number of rows. */
export type AgentListSection = { title: string; count: number; rows: AgentListRow[] };
export type AgentList = { self?: { name: string; ref?: string }; sections: AgentListSection[]; notes: string[] };

const isStatus = (s: string): s is AgentStatus => (AGENT_STATUSES as readonly string[]).includes(s);
const HEADER = /^(.+?) \((\d+)\):$/;
const PLAIN_HEADER = /^([A-Za-z][^:·[\]]*):$/;
const WRAPPER = /^<\/?other-sessions\b[^>]*>$/;
const SELF = /^This session(?: is|:)\s+(.+?)(?:\s+\[([^\]]+)\])?(?:\s+(?:—|-|–|\().*|\s*)$/;

/** `name [ref]` split into its parts. */
function nameRef(s: string): { name: string; ref?: string } {
	const m = /^(.*?)\s*\[([^\]]+)\]$/.exec(s);
	return m && m[1] ? { name: m[1], ref: m[2] } : { name: s };
}

/** A row's `·`-separated columns. A `·` inside a double-quoted title (written by whoever named the session, with
 *  `\"` and `\\` escapes) does not split. */
function columns(line: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	let escaped = false;
	for (const ch of line) {
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (quoted && ch === "\\") escaped = true;
		else if (ch === '"') quoted = !quoted;
		if (ch === "·" && !quoted) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out.map((c) => c.trim()).filter(Boolean);
}

function row(line: string): AgentListRow | undefined {
	const [first, ...fields] = columns(line);
	if (!first) return undefined;
	const i = fields.findIndex((f) => isStatus(f.toLowerCase()));
	const status = i >= 0 ? (fields.splice(i, 1)[0]!.toLowerCase() as AgentStatus) : undefined;
	return { ...nameRef(first), fields, ...(status && { status }) };
}

const hasDetail = (r: AgentListRow) => !!(r.ref || r.status || r.fields.length);

/** The tool's text as sections of rows, or undefined when nothing in it looks like a listing. */
export function parseAgentList(text: string): AgentList | undefined {
	const list: AgentList = { sections: [], notes: [] };
	// The open section; an uncounted one ("Title:") is only a section if some row under it looks like an agent.
	let open: { section: AgentListSection; counted: boolean; lines: string[]; at: number } | undefined;
	const close = () => {
		if (open && !open.counted) {
			if (open.section.rows.some(hasDetail)) open.section.count = open.section.rows.length;
			else {
				list.sections.splice(list.sections.indexOf(open.section), 1);
				list.notes.splice(open.at, 0, ...open.lines);
			}
		}
		open = undefined;
	};
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || WRAPPER.test(line)) continue;
		if (/^\s/.test(raw)) {
			const r = open && row(line);
			if (open && r) {
				open.section.rows.push(r);
				open.lines.push(line);
			} else list.notes.push(line);
			continue;
		}
		close();
		const self = list.self ? null : SELF.exec(line);
		if (self) {
			list.self = { name: self[1]!, ...(self[2] && { ref: self[2] }) };
			continue;
		}
		const h = HEADER.exec(line) ?? PLAIN_HEADER.exec(line);
		if (h) {
			const section = { title: h[1]!, count: h[2] === undefined ? 0 : Number(h[2]), rows: [] };
			list.sections.push(section);
			open = { section, counted: h[2] !== undefined, lines: [line], at: list.notes.length };
		} else list.notes.push(line);
	}
	close();
	return list.self || list.sections.length ? list : undefined;
}

/** One line for the tool row, e.g. "2 subagents · 5 peer sessions" or "5 peer sessions · 3 busy"; undefined when
 *  the text is not a listing. */
export function agentListSummary(text: string): string | undefined {
	const list = parseAgentList(text);
	if (!list) return undefined;
	const sections = list.sections.filter((s) => s.count > 0);
	if (!sections.length) return "no other agents";
	const parts = sections.map((s) => {
		const title = s.title.toLowerCase();
		return `${s.count} ${s.count === 1 ? title.replace(/s$/, "") : title}`;
	});
	const busy = sections.reduce((n, s) => n + s.rows.filter((r) => r.status === "busy").length, 0);
	if (busy) parts.push(`${busy} busy`);
	return parts.join(" · ");
}
