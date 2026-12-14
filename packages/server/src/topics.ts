// The publish/subscribe registry of the application layer: clients subscribe to named topics and a published text
// reaches every open subscriber, synchronously and in subscription order.

import type { Principal } from "@get-ouroboros/ouroboros-core";
import type { AppClient } from "./client.ts";

/** The topic of one session's live events: the clients showing it. */
export const sessionTopic = (id: string) => `session:${id}`;
/** What every client gets. */
export const GLOBAL_TOPIC = "global";
/** What only one user's clients get: their sessions list and settings (their feedback has its own topic). */
export const userTopic = (p: Principal) => `user:${p}`;
/** Who gets feedback changes: `feedback` for the shared store, else the topic of one user's own store. */
export const feedbackTopic = (p?: Principal) => (p === undefined ? "feedback" : `feedback:user:${p}`);
/** An extension's topic, namespaced away from the server's own. */
export const extTopic = (t: string) => `ext:${t}`;

/** Which clients are subscribed to which topics. */
export class Topics {
	private readonly byTopic = new Map<string, Set<AppClient>>();

	subscribe(client: AppClient, topic: string): void {
		let set = this.byTopic.get(topic);
		if (!set) this.byTopic.set(topic, (set = new Set()));
		set.add(client);
	}

	unsubscribe(client: AppClient, topic: string): void {
		const set = this.byTopic.get(topic);
		if (!set) return;
		set.delete(client);
		if (!set.size) this.byTopic.delete(topic);
	}

	isSubscribed(client: AppClient, topic: string): boolean {
		return this.byTopic.get(topic)?.has(client) ?? false;
	}

	/** Sends `text` to the open subscribers of `topic`, other than `except`. */
	publish(topic: string, text: string, except?: AppClient): void {
		const set = this.byTopic.get(topic);
		if (!set) return;
		for (const c of Array.from(set)) if (c !== except && c.isOpen()) c.send(text);
	}

	/** Drops every subscription of a client (it is gone). */
	drop(client: AppClient): void {
		for (const topic of this.byTopic.keys()) this.unsubscribe(client, topic);
	}
}
