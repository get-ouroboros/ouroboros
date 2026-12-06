# Using the packages in a fork

The packages are in GitHub Packages, which needs a token even to read them. Point the `@zolbooo` scope at it with an `.npmrc` in your project (keep the token itself out of the file):

```ini
@zolbooo:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

or the Bun equivalent in `bunfig.toml`:

```toml
[install.scopes]
"@zolbooo" = { url = "https://npm.pkg.github.com", token = "$GITHUB_TOKEN" }
```

The token needs the `read:packages` scope. Locally, `GITHUB_TOKEN=$(gh auth token) bun install` works once `gh` has that scope (`gh auth refresh -s read:packages`). In GitHub Actions, the workflow's `GITHUB_TOKEN` can read the packages only if the fork's repository is given access in each package's "Manage Actions access" setting; otherwise use a personal access token with `read:packages` stored as a secret.

Then `bun add @zolbooo/ouroboros-server @zolbooo/ouroboros-web` (plus `@zolbooo/ouroboros-acp` for `agy:` models) and start a server:

```ts
import { createBackend, newSessionId, parseModelSpec, Session, SessionManager, startServer } from "@zolbooo/ouroboros-server";
import { webDir } from "@zolbooo/ouroboros-web";
import { ACP_BACKENDS } from "@zolbooo/ouroboros-acp";

const root = process.cwd();
// The builder's cwd is the session's directory: the root, or a folder inside it opened from the page.
const sessions = new SessionManager(
	(_id, peers, cwd = root) =>
		new Session({
			// Side chats (/btw) and the simplifier run read-only.
			create: (kind, { side, ...opts }) => createBackend(kind, { ...opts, cwd, readOnly: side || opts.role !== "builder" }, ACP_BACKENDS),
			parseSpec: parseModelSpec,
			cwd,
			builder: { spec: "claude:opus" },
			simplifier: { spec: "agy:gemini-4-neon-medium" },
			rounds: 3,
			peers,
		}),
	newSessionId,
	root, // without it, sessions can't be opened in other folders
);
sessions.add(newSessionId());
const server = startServer({ sessions, port: 4390, webDir });
console.log(server.url);
```

To serve the page through a TLS-terminating reverse proxy on the same machine (such as `tailscale serve`), pass `remote: { hostname }`: the server then also accepts `Host: <hostname>:<port>` with an `https://` origin, and `server.remoteUrl` is the page's URL through the proxy.

`createBackend` builds Claude backends itself; other kinds come from the registry passed as its third argument (`ACP_BACKENDS` registers `agy`). A Claude-only app can leave out `@zolbooo/ouroboros-acp` and pass `kinds: ["claude"]` to `Session`. For a single-file executable, pass `servers: ACP_SERVERS` to `writeCompileEntry` (from `@zolbooo/ouroboros-server/compile-entry`) to embed the ACP server, as `scripts/compile-entry.ts` does.

To turn on the agents' feedback tool, pass `onFeedback: (report) => void feedback.add({ ...report, sessionId, cwd })` in the non-side branch of `create` (with `const feedback = new FeedbackStore()`), plus `listFeedback: () => feedback.list()` to give agents a `list_feedback` tool that shows what is already filed (newest first, without session or folder fields) so they skip repeats, and `feedback` to `startServer` so the page lists the entries. A fork's `configure` sees the tools in `mcpServers` and `allowedTools`, and the hook that tells which subagent filed an entry in `hooks.PreToolUse`; merge into them rather than replace them. A subagent's entry takes its model from the `agents` that `configure` returns when the subagent's own replies have not reported one yet. The default system prompt has `FEEDBACK_NOTE` appended (followed by `FEEDBACK_LIST_NOTE` when `listFeedback` is given), which tells the agent about the tools; a `configure` that replaces `systemPrompt` drops it (the agent keeps the tool, but nothing in its prompt mentions it), so append `FEEDBACK_NOTE` (and `FEEDBACK_LIST_NOTE`; both exported next to `FEEDBACK_TOOL` and `FEEDBACK_SERVER`) to your own prompt.

To give the builder a `wait_for_sessions` tool, pass `waitForPeers: (timeoutMs, signal) => sessions.waitForPeers(id, timeoutMs, signal)` in the builder's branch of `create` (the tool is Claude-only and never offered to the simplifier or a side chat). It resolves with a `PeerWaitResult` (`ended`: `"idle"`, `"timeout"` or `"aborted"`, plus the peers that finished, are still busy, or are waiting behind this session) once the other sessions in overlapping directories are idle, at most `timeoutMs` (the agent picks 1 to 60 minutes, default 10), or when `signal` aborts (stopping or ending the turn aborts it). Waits are served in the order they began: a session that started waiting later waits for the earlier one, so sessions waiting on each other take turns rather than deadlock. The default system prompt has `WAIT_NOTE` appended; a `configure` that replaces `systemPrompt` drops it, so append `WAIT_NOTE` (exported next to `WAIT_TOOL` and `WAIT_SERVER`) to your own. A `PreToolUse` hook approves `WAIT_TOOL` for the session's own agent and denies it to subagents, whose wait would mark the whole session as waiting while its other agents keep working.

See `src/index.ts` for the full setup (saved sessions, settings, feedback, the wake lock and titles). Without `webDir` the server still runs its WebSocket API, but `/` answers that the web UI is not built.

To build a custom UI, depend on `@zolbooo/ouroboros-web` and `vite`, and import the modules you want from `@zolbooo/ouroboros-web/src/*` (for example `@zolbooo/ouroboros-web/src/main.ts`). Copy `@zolbooo/ouroboros-web/index.html` as a starting point: the modules look up the elements with the ids `top`, `modes`, `flash`, `conn`, `cwd`, `sessions` and `panes`. Each UI module wires itself to the page when first imported, so import it once per page. Build with Vite and pass the output directory as `webDir`. The types the page and server exchange are in `@zolbooo/ouroboros-protocol`.

`@zolbooo/ouroboros-acp` depends on `antigravity-acp`, whose package ships a `bin/agy` that can shadow the real `agy` CLI in `node_modules/.bin`. Remove it after install, as this repository does with `"postinstall": "rm -f node_modules/antigravity-acp/bin/agy"`.

