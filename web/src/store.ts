// Shared client state: what the server last told us, plus persisted UI preferences.

import type { BtwEvent, SessionEvent, SessionState } from "../../src/session.ts";
import type { BackendKind, ModelInfo, SessionSummary } from "../../src/types.ts";
import type { SettingsMessage } from "./settings.ts";

export { EFFORTS, ROLES } from "../../src/types.ts";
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
