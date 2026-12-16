// In-memory Backend for tests. Replies are scripted; "hang" waits until interrupt().

import type { AgentCommand, AgentEvent, Backend, BackendKind, BackendOptions, Effort, ImageAttachment, ImplementerSettings, ModelInfo, Role, TurnResult } from "@get-ouroboros/ouroboros-protocol/types";
import { parseAgyEffort } from "@get-ouroboros/ouroboros-protocol/types";
import type { Usage } from "@get-ouroboros/ouroboros-protocol/usage";
import type { SessionEvent } from "../src/session.ts";

export type Reply = string | TurnResult | "hang" | ((prompt: string, onEvent: (e: AgentEvent) => void) => Promise<TurnResult>);

export class FakeBackend implements Backend {
	prompts: string[] = [];
	replies: Reply[] = [];
	resets = 0;
	closed = false;
	/** steer() result; undefined makes it look like a backend without steer. */
	canSteer: boolean | undefined = true;
	steered: string[] = [];
	/** When set, steer() resolves { delivered, cancel } and records each delivery here for the test to settle. */
	trackSteers = false;
	steerDeliveries: PromiseWithResolvers<boolean>[] = [];
	/** What a steer's cancel() resolves; when true it also settles delivered false, as a real backend does. */
	cancelResult = true;
	/** Whether a successful cancel() settles delivered false itself (a real backend does). */
	settleOnCancel = true;
	/** Replaces cancel() when set. */
	steerCancel?: () => Promise<boolean>;
	/** Images passed with each send() / steer(), in order. */
	sentImages: (ImageAttachment[] | undefined)[] = [];
	steeredImages: (ImageAttachment[] | undefined)[] = [];
	/** supportsImages() result. */
	imageSupport = true;
	private model: string;
	private effort?: Effort;
	private cancel?: () => void;
	/** Like Claude, a "claude" fake has implementer subagents (from opts.implementer, else the defaults). */
	implementer?: ImplementerSettings;
	setImplementer?: (settings: ImplementerSettings) => void;
	/** A "claude" fake has a research mode (from opts.research, else off). */
	research = false;
	setResearch?: (on: boolean) => void;
	/** Set from opts.yolo and by setYolo. */
	yolo = false;
	setYolo(on: boolean) {
		this.yolo = on;
	}

	constructor(
		readonly kind: BackendKind,
		readonly role: Role,
		model = "m1",
		effort?: Effort,
		/** Shared across backends to check ordering. */
		private log: string[] = [],
		readonly opts?: Partial<BackendOptions>,
	) {
		this.model = model;
		this.effort = effort;
		this.yolo = !!opts?.yolo;
		if (kind === "claude") {
			this.implementer = opts?.implementer ?? { model: "sonnet", effort: "medium" };
			this.setImplementer = (settings) => void (this.implementer = settings);
			this.research = !!opts?.research;
			this.setResearch = (on) => void (this.research = on);
		}
	}

	/** What usage() returns. */
	usageValue?: Usage;
	async usage() {
		return this.usageValue;
	}
	/** The backend changes its own model (like a fallback hop), starting a new conversation when `newConversation`. */
	hop(model: string, newConversation = false) {
		this.model = model;
		if (newConversation) this.opts?.onNewConversation?.();
	}
	/** setModel() starts a new conversation (a hop to another agent). */
	newConversationOnSetModel = false;

	/** listCommands() result and how often it was asked; undefined leaves the method out like a backend without any. */
	commandList: AgentCommand[] | undefined;
	commandCalls = 0;
	listCommands? = async (): Promise<AgentCommand[]> => {
		this.commandCalls++;
		return this.commandList ?? [];
	};

	async listModels(): Promise<ModelInfo[]> {
		return [{ id: `${this.kind}-a`, name: "A" }];
	}
	getModel() {
		return this.model;
	}
	async setModel(id: string) {
		this.model = id;
		if (this.newConversationOnSetModel) this.opts?.onNewConversation?.();
	}
	getEffort() {
		return this.kind === "agy" ? parseAgyEffort(this.model)?.effort : this.effort;
	}
	async setEffort(effort: Effort) {
		if (this.kind !== "agy") return void (this.effort = effort);
		const parsed = parseAgyEffort(this.model);
		if (!parsed) throw new Error("agy model id has no effort suffix");
		this.model = `${parsed.base}-${effort}`;
	}
	async supportsImages() {
		return this.imageSupport;
	}
	async send(prompt: string, onEvent: (e: AgentEvent) => void, images?: ImageAttachment[]): Promise<TurnResult> {
		this.prompts.push(prompt);
		this.sentImages.push(images);
		this.log.push(this.role);
		const r = this.replies.shift() ?? "ok";
		if (r === "hang") return new Promise((resolve) => (this.cancel = () => resolve({ text: "", stopReason: "cancelled" })));
		// interrupt() ends a scripted turn too (e.g. one waiting on a permission answer).
		if (typeof r === "function") return Promise.race([r(prompt, onEvent), new Promise<TurnResult>((resolve) => (this.cancel = () => resolve({ text: "", stopReason: "cancelled" })))]);
		const result = typeof r === "string" ? { text: r, stopReason: "end_turn" } : r;
		onEvent({ type: "text", text: result.text });
		return result;
	}
	async steer(text: string, images?: ImageAttachment[]) {
		this.steered.push(text);
		this.steeredImages.push(images);
		if (this.canSteer === true && this.trackSteers) {
			const d = Promise.withResolvers<boolean>();
			this.steerDeliveries.push(d);
			return {
				delivered: d.promise,
				cancel: async () => {
					if (this.steerCancel) {
						const ok = await this.steerCancel();
						if (ok && this.settleOnCancel) d.resolve(false);
						return ok;
					}
					if (this.cancelResult && this.settleOnCancel) d.resolve(false);
					return this.cancelResult;
				},
			};
		}
		return this.canSteer === true;
	}
	async interrupt() {
		this.cancel?.();
		this.cancel = undefined;
	}
	/** When set, reset() waits for it (a slow reset). */
	resetGate?: Promise<void>;
	async reset() {
		this.resets++;
		await this.resetGate;
	}
	async close() {
		this.closed = true;
	}
}

/** The event without its timestamp, so tests can compare events exactly. */
export function noTs(e: SessionEvent): SessionEvent {
	const { ts: _ts, ...rest } = e;
	return rest as SessionEvent;
}
