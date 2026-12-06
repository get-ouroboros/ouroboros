// Phone notifications through ntfy (https://ntfy.sh): a notification is published as JSON to the server of the
// user's topic URL. JSON (rather than headers) keeps non-ASCII titles and messages intact.

export interface NtfyConfig {
	/** The topic URL, e.g. https://ntfy.sh/my-topic: the last path segment is the topic, the rest is the server. */
	url: string;
	/** Access token for the server, or "" for none. */
	token: string;
}

export interface NtfyNotification {
	title: string;
	message: string;
	/** 1 (min) to 5 (max); ntfy's default is 3. */
	priority?: number;
	/** A URL opened when the notification is tapped. */
	click?: string;
	tags?: string[];
}

const MAX_MESSAGE_BYTES = 4000; // ntfy turns longer messages into attachments
const MAX_TITLE_CHARS = 250;

/** `s` cut to at most `maxBytes` UTF-8 bytes on a character boundary, with "…" when it was cut. */
function capBytes(s: string, maxBytes: number): string {
	const enc = new TextEncoder();
	if (enc.encode(s).length <= maxBytes) return s;
	const room = maxBytes - 3; // "…" is 3 bytes
	let out = "";
	let used = 0;
	for (const ch of s) {
		const n = enc.encode(ch).length;
		if (used + n > room) break;
		out += ch;
		used += n;
	}
	return `${out}…`;
}

/** Publishes `n` to the topic of `config.url`. Throws an Error with a readable message when ntfy refuses it or can't be reached. */
export async function publishNtfy(config: NtfyConfig, n: NtfyNotification, fetchFn: typeof fetch = fetch): Promise<void> {
	const u = new URL(config.url);
	const parts = u.pathname.split("/");
	const topic = parts.pop() ?? "";
	u.pathname = `${parts.join("/")}/`;
	u.search = "";
	u.hash = "";
	const title = [...n.title].length > MAX_TITLE_CHARS ? `${[...n.title].slice(0, MAX_TITLE_CHARS - 1).join("")}…` : n.title;
	const body: Record<string, unknown> = { topic, title, message: capBytes(n.message, MAX_MESSAGE_BYTES), priority: n.priority, click: n.click, tags: n.tags };
	for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
	let res: Response;
	try {
		res = await fetchFn(u.href, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...(config.token && { Authorization: `Bearer ${config.token}` }) },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(10_000),
		});
	} catch (e) {
		const timedOut = (e as Error)?.name === "TimeoutError";
		throw new Error(timedOut ? "ntfy did not answer in time." : `Could not reach ntfy: ${(e as Error)?.message ?? e}`, { cause: e });
	}
	if (res.ok) {
		void res.body?.cancel().catch(() => {});
		return;
	}
	let detail = "";
	try {
		const j = (await res.json()) as { error?: unknown };
		if (typeof j.error === "string") detail = `: ${j.error}`;
	} catch {}
	throw new Error(`ntfy answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${detail}`);
}
