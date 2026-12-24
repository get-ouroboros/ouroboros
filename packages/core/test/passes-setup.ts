// A session on rewindable fakes and event helpers, for the tests of repeated loops (/super-loop, /loop-review).
import { FINISH_PROMPTS, Session, type SessionEvent, type SessionOptions } from "../src/session.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend, noTs } from "./fake-backend.ts";

/** A fake that can rewind, so loop messages are editable; a checkpoint is how many prompts there were. */
class RewindBackend extends FakeBackend {
	checkpoint() {
		return String(this.prompts.length);
	}
	async rewind(cp: string) {
		this.prompts.splice(Number(cp));
	}
}

export function setup(o: Partial<SessionOptions> = {}) {
	const created: RewindBackend[] = [];
	const session = new Session({
		create: (kind, c) => {
			const b = new RewindBackend(kind, c.role, c.model, c.effort, [], c);
			created.push(b);
			return b;
		},
		parseSpec: (spec) => {
			const [kind, model] = spec.split(":") as [BackendKind, string];
			return { kind, model };
		},
		cwd: "/tmp/x",
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 2,
		...o,
	});
	const events: SessionEvent[] = [];
	session.subscribe((e) => events.push(noTs(e)));
	const [builder, simplifier] = created as [RewindBackend, RewindBackend];
	return { session, builder, simplifier, events };
}

export const tick = () => new Promise((r) => setTimeout(r, 5));
export const loopEnds = (events: SessionEvent[]) => events.filter((e) => e.type === "loop-end");
export const phases = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "phase" ? [e.text] : []));
export const userEvents = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "user" && e.source === "chat" ? [e] : []));
export const deliveries = (b: FakeBackend) => b.prompts.filter((p) => p === FINISH_PROMPTS.multi).length;
