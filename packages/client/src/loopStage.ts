import type { Role } from "@get-ouroboros/ouroboros-protocol";

/**
 * The tab a loop's stage change should switch to: the one agent whose turn just started (working now, not at the
 * last render), when a loop runs and that agent isn't already on show. Undefined when the tab should stay.
 */
export function stageTab(before: ReadonlySet<Role>, working: readonly Role[], loop: boolean, active: Role | undefined): Role | undefined {
	if (!loop) return undefined;
	const started = working.filter((r) => !before.has(r));
	return started.length === 1 && started[0] !== active ? started[0] : undefined;
}
