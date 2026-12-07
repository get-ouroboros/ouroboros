// Confirm-dialog shortcuts: Cmd+Enter (Ctrl+Enter off the Mac) confirms, Escape cancels. Pure, so it can be tested
// without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "isComposing">;

/** The confirm-dialog shortcuts on a platform (`navigator.platform`). */
export function confirmKeys(platform: string) {
	const mac = /Mac|iPhone|iPad/.test(platform);
	return {
		/** The confirm shortcut as shown on its button, and as an `aria-keyshortcuts` value. */
		okHint: mac ? "⌘↵" : "Ctrl+↵",
		okKeys: mac ? "Meta+Enter" : "Control+Enter",
		/**
		 * What a keydown does: "ok", "cancel", "ignore" (a shortcut's auto-repeat: swallow it, so a key held since
		 * before the dialog opened, e.g. the Cmd+Enter that sent "/exit", neither confirms nor presses the focused
		 * button), or undefined (not a shortcut: let it through).
		 */
		keyDown(ev: Keys): "ok" | "cancel" | "ignore" | undefined {
			if (ev.isComposing) return undefined;
			const mod = mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
			const action = ev.key === "Escape" ? "cancel" : ev.key === "Enter" && mod && !ev.altKey && !ev.shiftKey ? "ok" : undefined;
			return action && ev.repeat ? "ignore" : action;
		},
	};
}
