import type { Role } from "@get-ouroboros/ouroboros-protocol";

/** What a tool renderer is told about one call (see setToolRenderer in extend.ts). */
export interface ToolCallInfo {
	role: Role;
	/** The tool call's id. */
	id: string;
	name: string;
	input: unknown;
	/** The call's result text, once it has one. */
	output?: string;
	/** "stopped": the turn ended with no result for the call. */
	status: "started" | "completed" | "failed" | "stopped";
	/** True while history is replayed: don't animate, scroll or take focus. */
	replay: boolean;
}

/** Builds the element that stands for a tool call; see setToolRenderer in extend.ts. */
export type ToolRenderer = (call: ToolCallInfo) => HTMLElement | undefined | null | false | void;

const renderers = new Map<string, { render: ToolRenderer; removed?: (call: ToolCallInfo) => void }>();

/** Set (or with undefined remove) the renderer of the tool called `name`; see setToolRenderer in extend.ts. */
export function setToolRenderer(name: string, render: ToolRenderer | undefined, options?: ToolRendererOptions) {
	if (render) renderers.set(name, { render, removed: options?.removed });
	else renderers.delete(name);
}

/** Optional callbacks of a tool renderer; see setToolRenderer in extend.ts. */
export interface ToolRendererOptions {
	/** Called when upstream drops a call whose element was in the transcript (a rewind, a clear, a replay or session switch rebuilding the pane). */
	removed?: (call: ToolCallInfo) => void;
}

type Status = ToolCallInfo["status"];

/** A call a renderer took over: the renderer, what it was last told, and the element it returned (if any). */
export interface CustomCall {
	role: Role;
	id: string;
	/** The turn the call was made in. */
	turn: number;
	name: string;
	render: ToolRenderer;
	/** The renderer's `removed` callback, kept with `render` so replacing the renderer later doesn't change it. */
	removed?: (call: ToolCallInfo) => void;
	/** Adds a new element to the transcript (a later call's new element replaces the earlier one where it stands). */
	place: (node: HTMLElement) => void;
	status: Status;
	node?: HTMLElement;
	input?: unknown;
	output?: string;
}

/** Same value, by identity or (for the parsed inputs a backend repeats) by content. */
function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

/** Calls the renderer with the call's current state and puts the element it returns in place. False if it threw. */
function run(c: CustomCall, replay: boolean): boolean {
	let result: HTMLElement | undefined | null | false | void;
	try {
		result = c.render({ role: c.role, id: c.id, name: c.name, input: c.input, output: c.output, status: c.status, replay });
	} catch (err) {
		console.error(`Tool renderer for "${c.name}" failed:`, err);
		return false;
	}
	// An element, or nothing (undefined, null, false: no row); anything else (a Promise from an async renderer, a string) is a failed renderer.
	if (result !== undefined && result !== null && result !== false && (result as Node).nodeType !== 1) {
		console.error(`Tool renderer for "${c.name}" failed: it returned something other than an element`, result);
		return false;
	}
	const node = (result || undefined) as HTMLElement | undefined;
	const prev = c.node;
	c.node = node;
	if (node === prev) return true;
	if (!node) prev?.remove();
	else if (prev?.isConnected) prev.replaceWith(node);
	else c.place(node);
	return true;
}

/**
 * Hands a tool event to its renderer and puts the element it returns in place. The renderer is only called again when
 * the status, input or output changed. Returns false when upstream's own row should show: no renderer, a subagent's
 * call, or a renderer that threw on the call's first event.
 */
export function renderCustomCall(
	calls: Map<string, CustomCall>,
	role: Role,
	turn: number,
	e: { id: string; name: string; parentId?: string; status: Exclude<Status, "stopped">; input?: unknown; output?: string },
	replay: boolean,
	place: (node: HTMLElement) => void,
): boolean {
	let c = calls.get(e.id);
	const known = !!c;
	if (!c) {
		const r = e.parentId ? undefined : renderers.get(e.name);
		if (!r) return false;
		c = { role, id: e.id, turn, name: e.name, render: r.render, removed: r.removed, place, status: e.status };
	} else {
		const changed = c.status !== e.status || (e.input !== undefined && !same(e.input, c.input)) || (e.output !== undefined && e.output !== c.output);
		if (!changed) return true;
	}
	if (e.input !== undefined) c.input = e.input;
	if (e.output !== undefined) c.output = e.output;
	c.status = e.status;
	if (!run(c, replay)) return known; // a later call failing keeps what the earlier one rendered
	calls.set(e.id, c);
	return true;
}

/** The turn ended: calls still running got no result, so their renderers are told they were stopped. */
export function stopCustomCalls(calls: Map<string, CustomCall>, replay: boolean) {
	for (const c of calls.values()) {
		if (c.status !== "started") continue;
		c.status = "stopped";
		run(c, replay);
	}
}

/** Tells the call's renderer its element is gone (only calls that had one). A throwing callback is logged. */
function notifyRemoved(c: CustomCall, replay: boolean) {
	if (!c.node || !c.removed) return;
	try {
		c.removed({ role: c.role, id: c.id, name: c.name, input: c.input, output: c.output, status: c.status, replay });
	} catch (err) {
		console.error(`Tool renderer removal callback for "${c.name}" failed:`, err);
	}
}

/** Forget the calls of turns that are gone (a rewind removed them; their elements are detached already). */
export function pruneCustomCalls(calls: Map<string, CustomCall>, keep: (turn: number) => boolean, replay = false) {
	for (const [id, c] of calls)
		if (!keep(c.turn)) {
			calls.delete(id);
			notifyRemoved(c, replay);
		}
}

/** Forget every call (the pane was cleared; the elements are detached already). */
export function clearCustomCalls(calls: Map<string, CustomCall>, replay = false) {
	const all = [...calls.values()];
	calls.clear();
	for (const c of all) notifyRemoved(c, replay);
}
