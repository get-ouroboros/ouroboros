// Display names for Claude model ids and aliases, and a subagent's "Model · effort" label. Pure, so it can be tested.

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** "claude-opus-5-5" -> "Opus 5.5", "opus[1m]" -> "Opus (1M)": how the SDK names a model it lists under an alias. */
export function prettyModel(id: string): string {
	const alias = /^(sonnet|opus|haiku|fable|mythos)(\[1m\])?$/i.exec(id);
	if (alias) return `${cap(alias[1]!.toLowerCase())}${alias[2] ? " (1M)" : ""}`;
	const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
	if (!m) return id;
	return `${cap(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ""}${m[4] ? " (1M)" : ""}`;
}

/** A subagent's "Model · effort" label; just one when only one is known, "" when neither. */
export function modelEffortLabel(sub: { model?: string; effort?: string }): string {
	return [sub.model && prettyModel(sub.model), sub.effort].filter(Boolean).join(" · ");
}
