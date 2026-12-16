// Wire-level helpers of the application layer: reply shaping, the `rejected` message, the hosted refusals and the
// check of the `links` option's result.

import { isLocalPath } from "@get-ouroboros/ouroboros-protocol/types";
import type { HostLink } from "@get-ouroboros/ouroboros-protocol/types";

/** msg with the request id added, when there is one and msg is an object without its own `id`. */
export const withId = (msg: unknown, id: string | undefined) =>
	id !== undefined && msg && typeof msg === "object" && !Array.isArray(msg) && !("id" in msg) ? { ...msg, id } : msg;

/** A `rejected` message for an error, echoing the request id when there is one. */
export const rejected = (e: unknown, id?: string) => ({ type: "rejected", message: e instanceof Error ? e.message : String(e), ...(id !== undefined && { id }) });

/** The links of the `links` option that are safe to show: a non-empty `label` and a same-origin path `href`. */
export function sanitizeLinks(list: unknown): HostLink[] {
	if (!Array.isArray(list)) {
		console.warn("links: expected an array");
		return [];
	}
	const out: HostLink[] = [];
	for (const l of list) {
		const { label, href, method, placement, appearance } = (l ?? {}) as Record<string, unknown>;
		if (typeof label !== "string" || !label.trim() || !isLocalPath(href)) {
			console.warn("links: dropped an invalid entry");
			continue;
		}
		out.push({
			label,
			href,
			...(method === "post" && { method: "post" as const }),
			...(placement === "top" && { placement: "top" as const }),
			...(appearance === "button" && { appearance: "button" as const }),
		});
	}
	return out;
}

/** The client message types that act on the host itself rather than on the user's own sessions. A `hosted` server
 *  refuses them before `onMessage` or an extension sees them. NEW HOST-WIDE CONTROLS MUST BE ADDED HERE, so they are off
 *  on a hosted server by default. (`newSession` with a `cwd` is the one conditional case, see `hostedRefusal`.) */
const HOST_WIDE_TYPES: ReadonlySet<string> = new Set([
	"restart",
	"checkUpdate",
	"installUpdate",
	"enableRemote",
	"disableRemote",
	"ntfyTest",
	"setSettings",
	"listDirs",
	"setYolo",
]);

/** Why a hosted server refuses this message, or undefined to let it through. */
export function hostedRefusal(m: unknown): string | undefined {
	if (!m || typeof m !== "object") return undefined;
	const { type, cwd } = m as { type?: unknown; cwd?: unknown };
	if (typeof type === "string" && HOST_WIDE_TYPES.has(type)) return `"${type}" is not available on this server.`;
	if (type === "newSession" && cwd !== undefined) return `"newSession" with a cwd is not available on this server.`;
	return undefined;
}
