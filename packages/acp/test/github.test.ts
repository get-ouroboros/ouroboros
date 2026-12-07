import { describe, expect, test } from "bun:test";
import type { RequestInfo } from "@anthropic-ai/sandbox-runtime";
import { filterGithubRequest, type GithubRequest, githubReadOnly, MAX_GRAPHQL_BODY } from "../src/github";

const JSON_CT = "application/json";
const api = (method: string, target: string, extra: Partial<GithubRequest> = {}) =>
	githubReadOnly({ method, host: "api.github.com", target, ...extra });
const gql = (body: string, ...ct: [string?]) =>
	api("POST", "/graphql", { body, contentType: ct.length ? ct[0] : JSON_CT });
const q = (query: string, rest: Record<string, unknown> = {}) => gql(JSON.stringify({ query, ...rest }));

describe("REST and web", () => {
	test("reads are allowed", () => {
		expect(api("GET", "/repos/cli/cli").allow).toBe(true);
		expect(api("get", "/zen").allow).toBe(true);
		expect(api("HEAD", "/repos/cli/cli").allow).toBe(true);
		expect(api("OPTIONS", "/repos/cli/cli").allow).toBe(true);
		expect(githubReadOnly({ method: "GET", host: "GitHub.com", target: "/cli/cli/info/refs?service=git-upload-pack" }).allow).toBe(true);
	});

	test("writes are denied", () => {
		for (const m of ["POST", "PATCH", "PUT", "DELETE"]) expect(api(m, "/repos/cli/cli/issues/1").allow).toBe(false);
		const d = api("POST", "/repos/cli/cli/issues", { body: '{"title":"x"}', contentType: JSON_CT });
		expect(d.allow).toBe(false);
		expect(d.reason).toContain("read");
	});

	test("an encoded % is an ordinary character", () => {
		expect(api("GET", "/search/code?q=100%25+test").allow).toBe(true);
		expect(api("GET", "/search/issues?q=%25s").allow).toBe(true);
		expect(api("GET", "/repos/o/r/contents/50%25.txt").allow).toBe(true);
		expect(api("GET", "/search/code?q=caf%C3%A9").allow).toBe(true);
	});

	test("_method override is denied", () => {
		expect(api("GET", "/repos/cli/cli?_method=DELETE").allow).toBe(false);
		expect(api("GET", "/repos/cli/cli?a=1&%5FMethod=delete").allow).toBe(false);
	});

	test("non-GitHub hosts are denied", () => {
		for (const host of ["example.com", "uploads.github.com", "evil-github.com", "github.com.evil.com"]) {
			expect(githubReadOnly({ method: "GET", host, target: "/" }).allow).toBe(false);
		}
	});
});

const git = (method: string, target: string) => githubReadOnly({ method, host: "github.com", target });

describe("git", () => {
	test("upload-pack POST is allowed", () => {
		expect(git("POST", "/cli/cli/git-upload-pack").allow).toBe(true);
		expect(git("POST", "/cli/cli/git-upload-pack?x=1").allow).toBe(false);
	});
	test("receive-pack is denied", () => {
		const d = git("POST", "/cli/cli/git-receive-pack");
		expect(d.allow).toBe(false);
		expect(d.reason).toContain("git push");
		expect(git("GET", "/cli/cli.git/info/refs?service=git-receive-pack").allow).toBe(false);
		expect(git("GET", "/cli/cli.git/info/refs?service=git%2Dreceive%2Dpack").allow).toBe(false);
		expect(git("GET", "/cli/cli.git/info/refs?service=git-Receive-Pack").allow).toBe(false);
		expect(git("GET", "/cli/cli.git/info/refs?service=git-receive-pack%").allow).toBe(false);
		expect(git("GET", "/cli/cli.git/info/refs?service=git-%2572eceive-pack").allow).toBe(false);
	});
	test("files and searches that merely name receive-pack are readable", () => {
		expect(api("GET", "/repos/git/git/contents/builtin/receive-pack.c").allow).toBe(true);
		expect(api("GET", "/search/code?q=receive-pack").allow).toBe(true);
		expect(githubReadOnly({ method: "GET", host: "raw.githubusercontent.com", target: "/git/git/master/builtin/receive-pack.c" }).allow).toBe(true);
	});
});

describe("GraphQL", () => {
	test("queries are allowed", () => {
		expect(q("query{viewer{login}}").allow).toBe(true);
		expect(q("{viewer{login}}").allow).toBe(true);
		expect(q("query($n:Int){viewer{login}}", { variables: { n: 1 }, operationName: "x" }).allow).toBe(true);
		expect(q("query A{viewer{...F}} fragment F on User{login}").allow).toBe(true);
		expect(gql('{"query":"{viewer{login}}"}', "Application/JSON; charset=utf-8").allow).toBe(true);
	});

	test("mutations are denied", () => {
		const mutation = 'mutation{addStar(input:{starrableId:"x"}){clientMutationId}}';
		const d = q(mutation);
		expect(d.allow).toBe(false);
		expect(d.reason).toContain("mutations");
		expect(q(mutation, { variables: {} }).allow).toBe(false);
		expect(q(mutation, { variables: { a: 1 } }).allow).toBe(false);
		expect(q("query{viewer{login}} mutation M{addStar(input:{starrableId:\"x\"}){clientMutationId}}").allow).toBe(false);
		expect(q("subscription{x}").allow).toBe(false);
	});

	test("comments and strings do not confuse it", () => {
		expect(q("query{viewer{login}} # mutation{x}").allow).toBe(true);
		expect(q('query{search(query:"mutation{x}"){x}}').allow).toBe(true);
		expect(q("query{viewer{login}} #\nmutation{addStar(input:{starrableId:\"x\"}){clientMutationId}}").allow).toBe(false);
	});

	test("malformed bodies are denied", () => {
		expect(gql("{nope").allow).toBe(false);
		expect(gql("[]").allow).toBe(false);
		expect(gql('[{"query":"{viewer{login}}"}]').allow).toBe(false);
		expect(gql("null").allow).toBe(false);
		expect(gql("{}").allow).toBe(false);
		expect(gql('{"query":1}').allow).toBe(false);
		expect(q("not graphql {").allow).toBe(false);
		expect(q("fragment F on User{login}").allow).toBe(false);
		expect(api("POST", "/graphql", { contentType: JSON_CT }).allow).toBe(false);
	});

	test("duplicate query keys are denied", () => {
		expect(gql('{"query":"{viewer{login}}","query":"mutation{x}"}').allow).toBe(false);
		expect(gql('{"query":"{viewer{login}}","\\u0071uery":"mutation{x}"}').allow).toBe(false);
		expect(gql('{"query":"{viewer{login}}","variables":{"query":"a","query":"b"}}').allow).toBe(true);
	});

	test("wrong content types are denied", () => {
		const body = '{"query":"{viewer{login}}"}';
		expect(gql(body, "application/x-www-form-urlencoded").allow).toBe(false);
		expect(gql(body, "text/plain").allow).toBe(false);
		expect(gql(body, undefined).allow).toBe(false);
	});

	test("only the exact path is allowed", () => {
		const body = '{"query":"{viewer{login}}"}';
		expect(api("POST", "/graphql?x=1", { body, contentType: JSON_CT }).allow).toBe(false);
		expect(api("POST", "/graphql/", { body, contentType: JSON_CT }).allow).toBe(false);
		expect(api("GET", "/graphql").allow).toBe(false);
		expect(api("GET", "/graphql/?query=%7Bviewer%7D").allow).toBe(false);
		expect(api("HEAD", "/%47raphQL").allow).toBe(false);
	});
});

const info = (target: string, extra: Partial<RequestInfo> = {}): RequestInfo => ({
	scheme: "https",
	target: { host: "api.github.com", port: 443 },
	requestTarget: target,
	...extra,
});
const post = (body: string, headers: Record<string, string> = { "content-type": JSON_CT }) =>
	new Request("https://api.github.com/graphql", { method: "POST", body, headers });

describe("filterGithubRequest", () => {

	test("allows reads with the override headers removed", async () => {
		const d = await filterGithubRequest(new Request("https://api.github.com/repos/cli/cli"), info("/repos/cli/cli"));
		expect(d.action).toBe("allow");
		expect(d.removeHeaders).toContain("x-http-method-override");
		expect(d.removeHeaders).toContain("x-method-override");
	});

	test("allows a GraphQL query and denies a mutation", async () => {
		const ok = await filterGithubRequest(post('{"query":"{viewer{login}}"}'), info("/graphql"));
		expect(ok.action).toBe("allow");
		const bad = await filterGithubRequest(post('{"query":"mutation{x}"}'), info("/graphql"));
		expect(bad.action).toBe("deny");
		expect(bad.reason).toContain("mutations");
	});

	test("denies an oversize body", async () => {
		const big = `{"query":"{viewer{login}}","pad":"${"a".repeat(MAX_GRAPHQL_BODY)}"}`;
		expect((await filterGithubRequest(post(big), info("/graphql"))).action).toBe("deny");
		const stream = new ReadableStream<Uint8Array>({
			pull(c) {
				c.enqueue(new Uint8Array(MAX_GRAPHQL_BODY / 2 + 1));
			},
		});
		const chunked = new Request("https://api.github.com/graphql", {
			method: "POST",
			body: stream,
			headers: { "content-type": JSON_CT },
			duplex: "half",
		} as RequestInit);
		expect((await filterGithubRequest(chunked, info("/graphql"))).action).toBe("deny");
	});

	test("denies a compressed GraphQL body", async () => {
		const body = '{"query":"{viewer{login}}"}';
		expect((await filterGithubRequest(post(body, { "content-type": JSON_CT, "content-encoding": "gzip" }), info("/graphql"))).action).toBe("deny");
		expect((await filterGithubRequest(post(body, { "content-type": JSON_CT, "content-encoding": "identity" }), info("/graphql"))).action).toBe("allow");
	});

	test("denies invalid UTF-8", async () => {
		const req = new Request("https://api.github.com/graphql", {
			method: "POST",
			body: new Uint8Array([0x7b, 0xff, 0x7d]),
			headers: { "content-type": JSON_CT },
		});
		expect((await filterGithubRequest(req, info("/graphql"))).action).toBe("deny");
	});

	test("denies a GET with a body and a missing target", async () => {
		const get = new Request("https://api.github.com/zen");
		expect((await filterGithubRequest(get, info("/zen", { unshownBody: async () => true }))).action).toBe("deny");
		expect((await filterGithubRequest(get, info("/zen", { unshownBody: async () => false }))).action).toBe("allow");
		expect((await filterGithubRequest(get, { scheme: "https" })).action).toBe("deny");
	});

	test("uses the proxy's target host, not the URL", async () => {
		const req = new Request("https://api.github.com/zen");
		const d = await filterGithubRequest(req, info("/zen", { target: { host: "example.com", port: 443 } }));
		expect(d.action).toBe("deny");
	});
});
