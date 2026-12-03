/** What a grouping function sees of a top-level subagent when its row is added to the sidebar list. */
export interface AgentGroupInfo {
	/** The kind of subagent (e.g. "implementer"), when the backend reports it. */
	type?: string;
	/** Its display name, e.g. "Agent(implementer)". */
	name: string;
	/** Its task, in one line. */
	summary: string;
}

export type AgentGrouping = (sub: AgentGroupInfo) => string | undefined;

let grouping: AgentGrouping | undefined;

/** Set (or with undefined clear) how the sidebar's subagent list is grouped; see setAgentGrouping in extend.ts. */
export function setAgentGrouping(fn: AgentGrouping | undefined) {
	grouping = fn;
}

/** The heading a subagent's row goes under, or undefined to list it ungrouped (also when the function throws). */
export function agentGroup(sub: AgentGroupInfo): string | undefined {
	if (!grouping) return undefined;
	try {
		const g = grouping(sub);
		return typeof g === "string" && g.trim() ? g.trim() : undefined;
	} catch (err) {
		console.error("agent grouping failed", err);
		return undefined;
	}
}
