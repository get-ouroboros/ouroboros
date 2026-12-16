// Shared client state: what the server last told us, plus persisted preferences.

import { ROLES, type BackendKind, type ModelInfo, type Role, type SessionState } from "@get-ouroboros/ouroboros-protocol";

export { EFFORTS, ROLES } from "@get-ouroboros/ouroboros-protocol";
export const KIND_LABEL: Record<string, string> = { claude: "Claude", agy: "Antigravity" };

export const store = {
	state: null as SessionState | null,
	models: {} as Partial<Record<BackendKind, ModelInfo[]>>,
	/** How many sessions were working in the last "sessions" message. */
	busySessions: 0,
	/** The page offers /restart: the server handles it and says it is available now (from its last "restartable" message). */
	restartable: false,
	/** The downloaded update version a restart switches to (the last "restartable" message's `version`), if any. */
	restartVersion: undefined as string | undefined,
	/** Whether the server runs with `hosted: true` (from the last "sessions" message); undefined until one arrives. A hosted
	 *  server has no host-wide controls such as remote control. */
	hosted: undefined as boolean | undefined,
};

/** A role's label from the session state (e.g. "Builder"), else its id capitalised. */
export function roleLabel(role: string): string {
	return store.state?.agents?.find((a) => a.id === role)?.label ?? role.charAt(0).toUpperCase() + role.slice(1);
}

export const lowerLabel = (r: string) => roleLabel(r).toLowerCase();

/** Whether the session has the loop; assumed on until the first state arrives. */
export const hasLoop = () => store.state?.features?.loop ?? true;

/** Whether a message sent now goes as a loop task: the session has the loop and its Loop switch is on (assumed on
 *  until the first state arrives). */
export const loopEnabled = () => (store.state?.loopEnabled ?? true) && hasLoop();

let name = "Ouroboros";
/** The app's id for storage keys: its name in lowercase, dashed. */
let appId = "ouroboros";

/**
 * Sets the app's name (the server writes `appName` into the page's <title>; the page reads it before it puts a task
 * title in front of it). Empty keeps "Ouroboros". Call it before anything reads a storage key.
 */
export function setAppName(next: string) {
	name = next.trim() || "Ouroboros";
	appId = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ouroboros";
}

/** The app's name, "Ouroboros" unless setAppName said otherwise. */
export const appName = () => name;

/** A localStorage key scoped to the app: unchanged for ouroboros, `<app>.<key>` (minus any `ouroboros.` prefix) for any other app. Uses the app name current at the call. */
export const storageKey = (key: string) => (appId === "ouroboros" ? key : `${appId}.${key.replace(/^ouroboros\./, "")}`);

let storageOverride: Storage | undefined;

/** Replaces where preferences are kept (default `globalThis.localStorage`), for tests and hosts without one. */
export function setStorage(next: Storage | undefined) {
	storageOverride = next;
}

/** Where preferences are kept: what setStorage set, else the global localStorage. */
export const storage = (): Storage => storageOverride ?? globalThis.localStorage;

/**
 * A string preference in storage (key scoped by storageKey), restricted to known values. The key is resolved at each
 * get and set, so a preference made at load time still follows the app name set later.
 */
export function pref<T extends string>(key: string, fallback: T, allowed: readonly T[]) {
	return {
		get(): T {
			const v = storage().getItem(storageKey(key)) as T | null;
			return v != null && allowed.includes(v) ? v : fallback;
		},
		set(v: T) {
			storage().setItem(storageKey(key), v);
		},
	};
}

/** The roles that get a pane, in order: the session's agents (before the first state: none). */
export function paneRoles(): Role[] {
	const state = store.state;
	if (!state) return [];
	const agents = state.agents;
	if (!agents?.length) return ROLES.filter((r) => state.roles?.[r]);
	return agents.map((a) => a.id);
}

/** The primary role (the first pane): it gets the loop controls and titles the task. */
export const primaryRole = (): Role | undefined => paneRoles()[0];
