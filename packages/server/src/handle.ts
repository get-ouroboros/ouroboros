// The client-message dispatch of the application layer: what each `ClientMessage` does to the session, the session
// manager, the settings and feedback stores, and the host controls. Validation of the message's own shape stays here
// (a throw is the client's `rejected` reply); framing (JSON, `id`, hosted refusals, authorization) is the app's.

import { parseNtfyToken, parseNtfyUrl, type FeedbackStore, type Principal, type Session, type SessionManager, type SettingsStore } from "@get-ouroboros/ouroboros-core";
import type { ClientMessage, QuestionAnswer } from "@get-ouroboros/ouroboros-protocol/types";
import type { AppClient, ClientState, MessageContext } from "./client.ts";
import { extClientOf, type AppExtensionHandlers } from "./extensions.ts";
import { publishNtfy } from "./ntfy.ts";
import type { Topics } from "./topics.ts";

/** The indices an edit leaves out (client input): integer lists only, anything else is ignored. */
function editDrop(raw: unknown): { images?: number[]; files?: number[] } | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	return { images: integers(o.images), files: integers(o.files) };
}
const integers = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : undefined);

/** "/new <prompt>" and "/fork <prompt>": the new session's first message, a loop task when the client's Loop switch is on. */
const firstMessage = (s: Session, m: { prompt?: string; loop?: boolean }) =>
	m.prompt ? (m.loop ? s.startLoop(m.prompt) : s.chat(s.primary, m.prompt)) : undefined;

/** The handler for a client message type the server does not know (see ServerOptions.onMessage). */
export type MessageHandler = (msg: never, ctx: MessageContext) => boolean | Promise<boolean>;

/** What the message handler needs from the app: set up once per app. `appName` is the name to show, never blank. */
export interface HandleContext {
	sessions: SessionManager;
	topics: Topics;
	exts: AppExtensionHandlers[];
	settingsOf: (principal?: Principal) => SettingsStore | undefined;
	clickUrl: () => string | undefined;
	appName: string;
	feedbackOf: (principal?: Principal) => FeedbackStore | undefined;
	onMessage: MessageHandler | undefined;
	onEnableRemote: (() => Promise<string>) | undefined;
	onDisableRemote: (() => Promise<void>) | undefined;
	requestRestart: ((reply: (msg: unknown) => void) => Promise<void>) | undefined;
	installUpdate: (() => Promise<void>) | undefined;
	checkUpdate: (() => Promise<void>) | undefined;
}

/** `client`, `state`: the client the message came from and what the app keeps for it. */
export async function handle(ctx: HandleContext, client: AppClient, state: ClientState, m: ClientMessage, reply: (msg: unknown) => void, reqId: string | undefined): Promise<void> {
	const { sessions, topics, exts, settingsOf, clickUrl, appName, feedbackOf, onMessage, onEnableRemote, onDisableRemote, requestRestart, installUpdate, checkUpdate } = ctx;
	if (!m || typeof m !== "object") throw new Error("Expected a JSON object message.");
	const id = state.id;
	const principal = client.principal;
	const settings = settingsOf(principal);
	if (m.type === "active") {
		state.active = m.active === true;
		return;
	}
	if (m.type === "ntfyTest") {
		if (!settings) throw new Error("Settings are not available.");
		const saved = settings.get();
		try {
			// The fields as typed, when given: the test must not depend on whether saving them has gone through yet.
			const ntfyUrl = m.url === undefined ? saved.ntfyUrl : parseNtfyUrl(m.url);
			const ntfyToken = m.token === undefined ? saved.ntfyToken : parseNtfyToken(m.token);
			if (!ntfyUrl) return reply({ type: "ntfyTested", error: "Set an ntfy topic URL first." });
			const click = clickUrl();
			await publishNtfy({ url: ntfyUrl, token: ntfyToken }, { title: `${appName} test`, message: `Notifications from ${appName} will arrive here.`, ...(click && { click }) });
			return reply({ type: "ntfyTested" });
		} catch (e) {
			return reply({ type: "ntfyTested", error: (e as Error).message });
		}
	}
	if (m.type === "newSession") {
		if (m.cwd !== undefined && typeof m.cwd !== "string") throw new Error("cwd must be a string.");
		if (m.prompt !== undefined && typeof m.prompt !== "string") throw new Error("prompt must be a string.");
		const { id: newId, session: s } = sessions.create(m.cwd, principal);
		reply({ type: "sessionCreated", id: newId });
		return firstMessage(s, m);
	}
	if (m.type === "reorderFolders") {
		if (!Array.isArray(m.folders) || m.folders.some((f) => typeof f !== "string")) throw new Error("folders must be an array of strings.");
		return sessions.reorderFolders(m.folders, principal);
	}
	if (m.type === "closeFolder") {
		if (typeof m.folder !== "string") throw new Error("folder must be a string.");
		await sessions.closeFolder(m.folder, principal);
		return;
	}
	if (m.type === "listDirs") {
		if (m.path !== undefined && typeof m.path !== "string") throw new Error("path must be a string.");
		return reply({ type: "dirs", ...sessions.dirs(m.path) });
	}
	if (m.type === "deleteFeedback") {
		if (!state.feedback) throw new Error("Feedback is not available to you.");
		// Resolved only here (not for every message): a user the feedback is hidden from never gets their store followed.
		const feedback = feedbackOf(principal);
		if (!feedback) throw new Error("This server keeps no feedback.");
		if (typeof m.feedbackId !== "string" || !feedback.remove(m.feedbackId)) throw new Error("No such feedback entry.");
		return;
	}
	if (m.type === "dismissFeedback") {
		if (!state.feedback) throw new Error("Feedback is not available to you.");
		const feedback = feedbackOf(principal);
		if (!feedback) throw new Error("This server keeps no feedback.");
		if (typeof m.feedbackId !== "string" || typeof m.dismissed !== "boolean" || !feedback.setDismissed(m.feedbackId, m.dismissed)) throw new Error("No such feedback entry.");
		return;
	}
	if (m.type === "closeSession") {
		await sessions.close(String(m.id), principal);
		return;
	}
	const entry = sessions.get(id, principal);
	if (entry.id !== id) throw new Error("This session was closed; reload the page.");
	const session = entry.session;
	switch (m.type) {
		case "forkSession": {
			if (m.prompt !== undefined && typeof m.prompt !== "string") throw new Error("prompt must be a string.");
			const { id: newId, session: s, note } = await sessions.fork(id);
			reply({ type: "sessionCreated", id: newId, ...(note && { note }) });
			return firstMessage(s, m);
		}
		case "chat":
			return session.chat(m.role, String(m.text ?? ""), m.images, {
				...(typeof m.spec === "string" && m.spec.trim() && { spec: m.spec }),
				...(m.effort !== undefined && { effort: m.effort }),
				...(m.research === true && { research: true }),
				...(m.hidden === true && { hidden: true }),
			}, m.files);
		case "steer":
			return session.steer(m.role, String(m.text ?? ""), m.images, m.to, undefined, m.files);
		case "after":
			return session.after(m.role, String(m.text ?? ""), m.images, m.files, { hidden: m.hidden === true });
		case "sendNow":
			return session.sendNow(m.role);
		case "edit":
			return session.edit(m.role, String(m.mid ?? ""), String(m.text ?? ""), editDrop(m.drop), {
				...(typeof m.spec === "string" && m.spec.trim() && { spec: m.spec }),
				...(m.effort !== undefined && { effort: m.effort }),
			});
		case "cancelSteer":
			return session.cancelSteer(m.role, String(m.id ?? ""));
		case "cancelWakeup":
			return session.cancelWakeup(m.role);
		case "loop":
			if (typeof m.review !== "string") return session.startLoop(m.task, m.images, m.files, m.passes);
			// Passes repeat a task's loop; a review has none.
			if (m.passes !== undefined) throw new Error("A repeated loop needs a task.");
			return session.startReview(m.review);
		case "stop":
			return session.stop();
		case "handOver":
			return session.handOver();
		case "stopTask":
			return session.stopTask(m.role, String(m.taskId ?? ""), typeof m.message === "string" ? m.message : undefined);
		case "continueLoop":
			return session.continueLoop();
		case "ship":
			return session.ship();
		case "continueTurn":
			return session.continueTurn(m.role);
		case "setModel":
			return session.setModel(m.role, String(m.spec ?? ""));
		case "setEffort":
			return session.setEffort(m.role, m.effort);
		case "setRounds":
			return session.setRounds(Number(m.rounds));
		case "setFinish":
			return session.setFinish(m.finish);
		case "rename":
			if (typeof m.title !== "string") throw new Error("rename needs a string `title`.");
			return session.rename(m.title);
		case "setLoop":
			if (typeof m.on !== "boolean") throw new Error("setLoop needs a boolean `on`.");
			return session.setLoopEnabled(m.on);
		case "setYolo":
			if (typeof m.on !== "boolean") throw new Error("setYolo needs a boolean `on`.");
			return session.setYolo(m.on);
		case "setResearch":
			if (typeof m.on !== "boolean") throw new Error("setResearch needs a boolean `on`.");
			return session.setResearch(m.on);
		case "setImplementer":
			return session.setImplementer({ model: m.model, effort: m.effort });
		case "listModels":
			return reply({ type: "models", models: await session.listModels() });
		case "listCommands":
			return reply({ type: "commands", role: m.role, commands: await session.listCommands(m.role) });
		case "permission":
			return session.answerPermission(String(m.id), m.allow === true);
		case "setSettings":
			if (!settings) throw new Error("Settings are not available.");
			settings.update(m.settings);
			return;
		case "btw":
			return session.btw(m.role, String(m.text ?? ""));
		case "btwStop":
			return session.btwStop(m.role);
		case "btwClose":
			return session.btwClose(m.role);
		case "enableRemote":
			if (!onEnableRemote) throw new Error("Remote control is not available.");
			try {
				return reply({ type: "remoteEnabled", url: await onEnableRemote() });
			} catch (e) {
				return reply({ type: "remoteEnabled", error: (e as Error).message });
			}
		case "disableRemote":
			if (!onDisableRemote) throw new Error("Remote control is not available.");
			try {
				await onDisableRemote();
				return reply({ type: "remoteDisabled" });
			} catch (e) {
				return reply({ type: "remoteDisabled", error: (e as Error).message });
			}
		case "resolveOutstanding":
			if (typeof m.id !== "string" || typeof m.answered !== "boolean") throw new Error("Bad request.");
			return session.resolveOutstanding(m.role, m.id, m.answered);
		case "question":
			return session.answerQuestion(String(m.id), parseAnswers(m.answers));
		case "restart":
			if (requestRestart) return requestRestart(reply);
		// Without onRestart, onMessage may still handle it.
		// falls through
		default: {
			const type = (m as { type?: unknown }).type;
			if (checkUpdate && type === "checkUpdate") return checkUpdate();
			if (installUpdate && type === "installUpdate") return installUpdate();
			// Synchronous up to here, so an extension sees one client's messages in order.
			if (typeof type === "string" && exts.length) {
				const ext = extClientOf(client, state, sessions, topics);
				ext.reqId = reqId;
				for (const x of exts) if (x.onMessage?.(m as never, ext)) return;
			}
			if (typeof type === "string" && onMessage && (await onMessage(m as never, {
						sessionId: id,
						session,
						...(principal !== undefined && { principal }),
						id: reqId,
						reply,
					}))) return;
			throw new Error(`Unknown message type "${String(type)}".`);
		}
	}
}

/** Client-sent question answers, checked for shape; undefined (dismiss) when absent. */
function parseAnswers(v: unknown): QuestionAnswer[] | undefined {
	if (v === undefined || v === null) return undefined;
	if (!Array.isArray(v)) throw new Error("Answers must be a list.");
	return v.map((a) => {
		const o = (a ?? {}) as Record<string, unknown>;
		if (!Array.isArray(o.selected) || !o.selected.every((x) => typeof x === "string")) throw new Error("Each answer needs a list of selected options.");
		if (o.other !== undefined && typeof o.other !== "string") throw new Error("An answer's description must be text.");
		return { selected: o.selected as string[], ...(typeof o.other === "string" && { other: o.other }) };
	});
}
