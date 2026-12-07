// The request policy that lets the sandboxed read-only agent read GitHub, and nothing else. The sandbox's TLS-terminating
// proxy hands every decrypted request to filterGithubRequest; GitHub's API is read through GET and through GraphQL queries
// (which travel in a POST body), and git fetches are POSTs too, so the method alone can't tell a read from a write.

import type { FilterRequestCallback, RequestDecision } from "@anthropic-ai/sandbox-runtime";
import { Kind, parse } from "graphql";

/** The exact hosts the agent may reach: the API, the web and git endpoints, and the read-only content hosts. No
 *  wildcards, and not uploads.github.com. */
export const GITHUB_HOSTS = [
	"api.github.com",
	"github.com",
	"codeload.github.com",
	"raw.githubusercontent.com",
	"objects.githubusercontent.com",
];

/** The hosts the masked GitHub token may be injected for. */
export const GITHUB_TOKEN_HOSTS = ["api.github.com", "github.com"];

/** The reason a refused request carries; the agent reads it. */
const GITHUB_DENIED = "Ouroboros lets the read-only reviewer only read from GitHub";

/** The largest GraphQL request body read for inspection. */
export const MAX_GRAPHQL_BODY = 1 << 20;

/** Headers some servers read as a method override; dropped from every allowed request. */
const OVERRIDE_HEADERS = ["x-http-method-override", "x-http-method", "x-method-override"];

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const UPLOAD_PACK = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/git-upload-pack$/;

export type GithubRequest = {
	method: string;
	host: string;
	/** The origin-form request target as spelled: path and optional query. */
	target: string;
	contentType?: string;
	/** The request body as UTF-8 text; only read for GraphQL. */
	body?: string;
};

export type GithubDecision = { allow: boolean; reason?: string };

const deny = (detail: string): GithubDecision => ({ allow: false, reason: `${GITHUB_DENIED}: ${detail}` });
const allow: GithubDecision = { allow: true };

/** s with its ASCII percent-escapes decoded until nothing changes (so a double encoding can't hide a word), at most 4
 *  times. Other escapes and a lone `%` (a decoded `%25`) stay as they are: only ASCII words are looked for. */
function decodeFully(s: string): string {
	let cur = s;
	for (let i = 0; i < 4; i++) {
		const next = cur.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
		if (next === cur) break;
		cur = next;
	}
	return cur;
}

/** Whether a request to POST /graphql on api.github.com is one whose body the policy must read. */
function needsGraphqlBody(req: Pick<GithubRequest, "method" | "host" | "target">): boolean {
	return (
		req.method.toUpperCase() === "POST" && req.host.toLowerCase() === "api.github.com" && req.target === "/graphql"
	);
}

/** The keys directly inside the top-level object of JSON text, decoded. Only meant for text JSON.parse accepted. */
function topLevelKeys(text: string): string[] {
	const keys: string[] = [];
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "{" || c === "[") depth++;
		else if (c === "}" || c === "]") depth--;
		else if (c === '"') {
			const start = i;
			for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
			if (depth !== 1) continue;
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j] as string)) j++;
			if (text[j] === ":") keys.push(JSON.parse(text.slice(start, i + 1)) as string);
		}
	}
	return keys;
}

/** Decides a GraphQL POST body: a single JSON object whose query document holds only queries. */
function graphqlDecision(req: GithubRequest): GithubDecision {
	const mediaType = (req.contentType ?? "").split(";")[0]?.trim().toLowerCase();
	if (mediaType !== "application/json") return deny("GraphQL requests must be application/json");
	if (req.body === undefined) return deny("the GraphQL request has no body");
	let json: unknown;
	try {
		json = JSON.parse(req.body);
	} catch {
		return deny("the GraphQL body is not valid JSON");
	}
	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		return deny("the GraphQL body must be a single JSON object");
	}
	const keys = topLevelKeys(req.body);
	if (new Set(keys).size !== keys.length) return deny("the GraphQL body has duplicate keys");
	const query = (json as Record<string, unknown>).query;
	if (typeof query !== "string") return deny("the GraphQL body has no query string");
	let doc: ReturnType<typeof parse>;
	try {
		doc = parse(query, { noLocation: true });
	} catch {
		return deny("the GraphQL query does not parse");
	}
	const ops = doc.definitions.filter((d) => d.kind === Kind.OPERATION_DEFINITION);
	if (ops.length === 0) return deny("the GraphQL document has no operation");
	if (ops.some((d) => d.kind === Kind.OPERATION_DEFINITION && d.operation !== "query")) {
		return deny("GraphQL mutations are refused");
	}
	return allow;
}

/** The policy: reads are allowed, writes (REST methods, GraphQL mutations, git push) are not. */
export function githubReadOnly(req: GithubRequest): GithubDecision {
	const host = req.host.toLowerCase();
	if (!GITHUB_HOSTS.includes(host)) return deny(`${req.host} is not a GitHub host`);
	const method = req.method.toUpperCase();
	const target = req.target;
	const qIndex = target.indexOf("?");
	const rawPath = qIndex < 0 ? target : target.slice(0, qIndex);
	const rawQuery = qIndex < 0 ? "" : target.slice(qIndex + 1);

	const decodedPath = decodeFully(rawPath).toLowerCase().replace(/\/+$/, "");
	const decodedQuery = decodeFully(rawQuery).toLowerCase();
	const queryNames = rawQuery.split(/[&;]/).map((p) => decodeFully((p.split("=")[0] ?? "").replace(/\+/g, " ")).toLowerCase());
	if (queryNames.includes("_method")) return deny("method overrides are refused");
	// git push: the receive-pack discovery GET and the receive-pack POST (which falls to the final deny anyway).
	if (host === "github.com" && (decodedPath.endsWith("/git-receive-pack") || (decodedPath.endsWith("/info/refs") && decodedQuery.includes("receive-pack")))) {
		return deny("git push is refused");
	}

	if (READ_METHODS.has(method)) {
		if (host === "api.github.com" && decodedPath === "/graphql") {
			return deny("GraphQL must be sent as a POST");
		}
		return allow;
	}
	if (method === "POST") {
		if (host === "github.com" && UPLOAD_PACK.test(target)) return allow;
		if (needsGraphqlBody(req)) return graphqlDecision(req);
	}
	return deny(`${method} requests are refused`);
}

/** Reads a request body as UTF-8, or undefined if it is over `cap` bytes or not valid UTF-8. */
async function readCapped(request: Request, cap: number): Promise<string | undefined> {
	const length = request.headers.get("content-length");
	if (length !== null && Number(length) > cap) return undefined;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const all = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		all.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(all);
	} catch {
		return undefined;
	}
}

function refuse(request: Request, reason: string): RequestDecision {
	if (process.env.OUROBOROS_DEBUG) {
		console.error(`[agy sandbox] denied ${request.method} ${new URL(request.url).hostname}: ${reason}`);
	}
	return { action: "deny", reason };
}

/** The sandbox proxy's request filter: githubReadOnly on each decrypted request. Fails closed. */
export const filterGithubRequest: FilterRequestCallback = async (request, info) => {
	const host = info?.target?.host ?? new URL(request.url).hostname;
	const target = info?.requestTarget;
	if (target === undefined) return refuse(request, `${GITHUB_DENIED}: the request target is unknown`);
	if (info?.unshownBody && (await info.unshownBody())) {
		return refuse(request, `${GITHUB_DENIED}: a GET with a body is refused`);
	}
	const req: GithubRequest = {
		method: request.method,
		host,
		target,
		contentType: request.headers.get("content-type") ?? undefined,
	};
	if (needsGraphqlBody(req)) {
		// The body is judged as sent; a compressed one would be read differently upstream.
		const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
		if (encoding && encoding !== "identity") return refuse(request, `${GITHUB_DENIED}: a compressed GraphQL body is refused`);
		const body = await readCapped(request, MAX_GRAPHQL_BODY);
		if (body === undefined) return refuse(request, `${GITHUB_DENIED}: the GraphQL body is too large or not UTF-8`);
		req.body = body;
	}
	const decision = githubReadOnly(req);
	if (!decision.allow) return refuse(request, decision.reason ?? GITHUB_DENIED);
	return { action: "allow", removeHeaders: OVERRIDE_HEADERS };
};
