// Shared client state: what the server last told us, plus persisted UI preferences.

import type { BackendKind, BtwEvent, ModelInfo, SessionEvent, SessionState, SessionSummary } from "@zolbooo/ouroboros-protocol";
import type { SettingsMessage } from "./settings.ts";

export { EFFORTS, ROLES } from "@zolbooo/ouroboros-protocol";
export const KIND_LABEL: Record<string, string> = { claude: "Claude", agy: "Antigravity" };

/** Server -> client messages: session events plus the connection-only ones. */
export type ServerMessage =
	| SessionEvent
	| BtwEvent
	| { type: "replay"; events: SessionEvent[] }
	| { type: "models"; models: Partial<Record<BackendKind, ModelInfo[]>> }
	| { type: "rejected"; message: string }
	| { type: "sessions"; sessions: SessionSummary[] }
	| { type: "sessionCreated"; id: string }
	| SettingsMessage;

export const store = {
	state: null as SessionState | null,
	models: {} as Partial<Record<BackendKind, ModelInfo[]>>,
};

/** A role's label from the session state (e.g. "Builder"), else its id capitalised. */
export function roleLabel(role: string): string {
	return store.state?.agents?.find((a) => a.id === role)?.label ?? role.charAt(0).toUpperCase() + role.slice(1);
}

/** Whether the session has the loop / plan mode; assumed on until the first state arrives. */
export const hasFeature = (f: "loop" | "plan") => store.state?.features?.[f] ?? true;

/** A string preference in localStorage, restricted to known values. */
export function pref<T extends string>(key: string, fallback: T, allowed: readonly T[]) {
	return {
		get(): T {
			const v = localStorage.getItem(key) as T | null;
			return v != null && allowed.includes(v) ? v : fallback;
		},
		set(v: T) {
			localStorage.setItem(key, v);
		},
	};
}
