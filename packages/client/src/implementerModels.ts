// The composer's autocomplete for the implementer subagents' model and effort. Pure, so it can be tested.
import { EFFORTS, IMPLEMENTER_MODELS, type ImplementerSettings, isValidImplementerModel, type ModelInfo } from "@get-ouroboros/ouroboros-protocol";
import { prettyModel } from "./modelName.ts";

type Choice = { name: string; hint: string };
type Model = { id: string; label: string };

/** A listed model's name, unless it only repeats the id (the server's static fallback list): then the prettified id. */
const labelOf = (id: string, name?: string) => (name && name.toLowerCase() !== id ? name : prettyModel(id));

/** An implementer model's display name: an alias's label, else the listed name, else the prettified id. */
export function implementerModelName(id: string, listed: readonly ModelInfo[] = []): string {
	const lower = id.toLowerCase();
	return IMPLEMENTER_MODELS.find((m) => m.id === lower)?.label ?? labelOf(lower, listed.find((m) => m.id.toLowerCase() === lower)?.name);
}

/** The aliases, then the listed Claude models with a valid implementer id, then the current model if it's none of those. */
function candidates(current: string, listed: readonly ModelInfo[]): Model[] {
	const all: Model[] = [...IMPLEMENTER_MODELS];
	const seen = new Set(all.map((m) => m.id));
	for (const m of listed) {
		const id = m.id.toLowerCase();
		if (seen.has(id) || !isValidImplementerModel(id)) continue;
		seen.add(id);
		all.push({ id, label: labelOf(id, m.name) });
	}
	if (current && !seen.has(current)) all.push({ id: current, label: prettyModel(current) });
	return all;
}

/** How well a model matches `q`: 0 id prefix, 1 label prefix, 2 substring of either, 3 no match. */
function rank(m: Model, q: string): number {
	const label = m.label.toLowerCase();
	if (m.id.startsWith(q)) return 0;
	if (label.startsWith(q)) return 1;
	return m.id.includes(q) || label.includes(q) ? 2 : 3;
}

/** Ranked choices, best first; equal ranks keep their order. */
const ranked = (xs: { r: number; c: Choice }[]) =>
	xs
		.filter((x) => x.r < 3)
		.toSorted((a, b) => a.r - b.r)
		.map((x) => x.c);

const modelChoices = (typed: string, current: string, listed: readonly ModelInfo[]) =>
	candidates(current, listed).map((m) => ({ r: rank(m, typed), c: { name: m.id, hint: `${m.label}${m.id === current ? " (current)" : ""}` } }));

/** "/model implementer <typed>" completions: the implementer models matching `typed` (id or label), best first. */
export function implementerModelChoices(typed: string, current: string, listed: readonly ModelInfo[]): Choice[] {
	return ranked(modelChoices(typed.toLowerCase(), current, listed));
}

/** "/implementer <typed>" completions: models and efforts for the first word (an effort prefix ranks with model id
 *  prefixes, after them); after a model, its efforts. */
export function completeImplementer(typed: string, current: ImplementerSettings, listed: readonly ModelInfo[]): Choice[] {
	const words = typed.toLowerCase().split(/\s+/);
	if (words.length === 1) {
		const q = words[0]!;
		const efforts = EFFORTS.filter((e) => e.startsWith(q)).map((e) => ({ r: 0, c: { name: e, hint: `Effort${e === current.effort ? " (current)" : ""}` } }));
		const models = modelChoices(q, current.model, listed);
		return ranked([...models.filter((x) => x.r === 0), ...efforts, ...models.filter((x) => x.r > 0)]);
	}
	const [model, partial] = words as [string, string];
	if (words.length > 2 || !isValidImplementerModel(model)) return [];
	const label = implementerModelName(model, listed);
	return EFFORTS.filter((e) => e.startsWith(partial)).map((e) => ({
		name: `${model} ${e}`,
		hint: `${label} · ${e}${model === current.model && e === current.effort ? " (current)" : ""}`,
	}));
}
