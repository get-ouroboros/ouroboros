# Ouroboros

A small coding-agent harness with a local web UI. Its main feature is the builder loop: a builder agent writes the code, a simplifier agent reviews the result, first for correctness and then for simplifications, without editing anything, and the builder then fixes the bugs it confirms and implements the simplifications it agrees with. You can also chat with either agent directly, and the output of both is streamed live, one at a time or side by side.

## Prerequisites

- [Bun](https://bun.sh)
- For Claude models (the Claude Agent SDK): a Claude Code login, or `ANTHROPIC_API_KEY` set
- For Antigravity models: `agy` installed and signed in

Install dependencies with `bun install`, then build the web UI with `bun run build` (`bun run start` builds first; `bun run dev:web` rebuilds on change). The UI is a Vite + TypeScript project in `packages/web/`; the server serves its build output from `packages/web/dist`. Styles are CSS Modules (`*.module.css`) next to the component that uses them; `packages/web/src/global.css` holds only the theme tokens, the reset and bare-element defaults.

## Running

```sh
bun src/index.ts [options] [task...]
```

or run `bun link` once and then use `ouroboros`. The server listens on `127.0.0.1` only and prints a URL on a fresh random `.localhost` name, such as `http://brave-otter-42.localhost:4317/?token=…` (another free port if 4317 is taken), and waits. While it runs, press `b` to open the page in your browser, `c` to copy its URL, or `r` to turn on remote control (the `--remote` Phone URL, through Tailscale); `--open` opens the browser at startup. With `--remote` it still binds `127.0.0.1` only, and additionally accepts requests for `<machine>.<tailnet>.ts.net:<port>` with an `https://` origin, which only arrive through a local `tailscale serve` (see [Remote access](#remote-access)). If a task is given as arguments, the loop starts with it as soon as the page connects. Press Ctrl+C in the terminal to quit; both agents are shut down.

One server can run several sessions, in the launch directory (`--cwd`, default the current directory) or in folders inside it, opened as workspaces (see the sessions sidebar below). The first is the one the command line starts (with `--resume` and the task, if given); the others start with the same models, effort, rounds, finish mode and `--yolo`, each with its own saved-session id, all belonging to the launch's workspace. The page URL's `session=<id>` parameter picks which one it shows. When several sessions work in the same or overlapping directories (one inside the other), each agent's next prompt starts with a short note listing the other sessions (title or last task, busy or idle, and their directory when it differs) and asking it not to touch their files or commit their changes; the note is repeated only when that list changes, and it is not shown in the transcript. On exit one command resumes them all: `To resume this workspace: ouroboros --resume <workspace id>` (with "this session" wording when only one session started). Sessions closed in the sidebar during the run are left out of it.

Once either agent has started a conversation, ouroboros saves each agent's backend session id, model and effort, and the launch's Loop on/off, to `~/.ouroboros/sessions/<id>.json` (`OUROBOROS_SESSIONS_DIR` overrides the directory), and lists the launch's started sessions in `<workspace id>.workspace.json` next to them. On exit, including crashes, it prints one resume command with the workspace id; resuming it reopens every listed session with its own models, effort, implementer settings, rounds, finish mode and conversations (the first one also sets the launch directory and Loop on/off), skipping with a warning any that can no longer be loaded or whose folder is gone. A resumed workspace keeps its id. A plain session id from an older launch can still be passed to `--resume`. Resuming continues the Claude conversation through the Agent SDK's `resume` option and the Antigravity one through ACP `session/resume` or `session/load`; if the ACP agent supports neither, that agent starts a new conversation with a warning. The web transcript is not restored.

Options:

| Flag | Meaning |
| --- | --- |
| `--builder-model <spec>` | Builder model, default `claude:claude-opus-5-5` |
| `--builder-effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`; default `medium` (Claude only) |
| `--simplifier-model <spec>` | Simplifier model, default `agy:gemini-4-neon-medium` |
| `--simplifier-effort <level>` | Only valid when the simplifier uses a Claude model |
| `--implementer-model <model>` | Model of the Claude builder's `implementer` subagents: `sonnet` (default), `opus`, `haiku`, `fable`, `inherit` (the builder's own model) or a Claude model id such as `claude-sonnet-5-5` (an optional `claude:` prefix is ignored). Ignored when the builder is not a Claude model |
| `--implementer-effort <level>` | Effort of the implementer subagents: `low`, `medium` (default), `high`, `xhigh` or `max` |
| `--rounds <n>` | Review/apply rounds per loop, default 2 |
| `--finish <multi\|pr\|custom>` | What the builder does when a loop finishes: `multi` (default) commits the changes as a series of independent, atomic commits, one concern each; `pr` creates a feature branch if on the default branch, commits the changes as atomic commits (or one commit if they form a single concern), pushes and opens a pull request with `gh` (or, after a follow-up message, pushes to the pull request it already opened instead of opening another); `custom` delivers the changes however the task itself says (for example "open a PR against `develop`" or "don't commit"), and does nothing if it doesn't say |
| `--cwd <dir>` | Launch directory, default the current directory: the first session runs here, and folders inside it can be opened as workspaces |
| `--port <n>` | Port. Without it the server tries 4317 and falls back to a free port if 4317 is taken; with it, the server exits with an error if that port is taken |
| `--remote` | Also serve the page to your tailnet over HTTPS through `tailscale serve`, for a phone; prints the URL and a QR code. See [Remote access](#remote-access) |
| `-r`, `--resume <id>` | Resume a saved workspace (every session of a launch, printed on exit) or a single saved session. For a session (a workspace's first one): both agents' conversations, models, effort, rounds and working directory, plus the implementer settings, finish mode and Loop on/off. A session opened in a workspace resumes under its original launch directory, so the other workspaces stay available. Flags given alongside override the saved settings (`--cwd` makes the given directory the launch directory; the session keeps its saved directory if it is inside it, otherwise the given directory becomes the session's too); a role whose backend kind or cwd changes starts a new conversation |
| `--yolo` | Skip permission prompts |
| `--open` | Open the browser at startup (or press `b` while running) |
| `-h`, `--help` | Show help |

### Remote access

`ouroboros --remote` lets you use the page from a phone. It runs `tailscale serve` in the foreground as a child process, proxying `https://<machine>.<tailnet>.ts.net:<port>` (the same port as the local server) to the server on `127.0.0.1`, and prints that Phone URL with the token, plus a QR code of it. Requirements: Tailscale on the Mac and on the phone, signed in to the same tailnet, with MagicDNS and HTTPS certificates enabled for the tailnet (in the admin console's DNS page). Both the URL's token and therefore the QR code change at every launch. The first load may take a few seconds while Tailscale issues the certificate.

- Anyone in your tailnet who has the URL can drive the agents, exactly as from the Mac.
- The Mac must stay awake; the wake lock only holds it awake while agents are working.
- The proxy stops when ouroboros quits. If ouroboros is killed with SIGKILL, the `tailscale serve` child may outlive it: check `tailscale serve status` and remove it with `tailscale serve --https=<port> off`. Ouroboros never runs `tailscale funnel` or `tailscale serve reset`.

## The page

The left sidebar lists the server's sessions (title, or "New session", with a pulsing dot while one is working; the one on show is highlighted). Sessions are grouped by directory (the launch directory always shows, as its own heading), each heading with a **+** button that starts another session there. **Open folder…** opens a folder browser for starting one in a folder inside the launch directory; either switches to the new session. Clicking a session switches to it, and its × button closes it (shutting down its agents). Under the session on show, the sidebar lists its latest turn's top-level subagents for each agent (labelled Builder and Simplifier when both have some): name, task and running/completed/failed status, updated live. A subagent from an earlier turn that the latest turn messages again (SendMessage) or resumes is listed with that turn too. Background subagents are listed there as well, not in the background-tasks strip above the composer; the title bar of a running one's window has **Stop** and **Stop & message** buttons (the latter stops it and sends the main agent a message). Selecting one shows its window in place of that agent's main transcript (switching the view to that agent if needed), and **Main agent** (or the window's back button) switches back. On wide screens the sidebar's hide button collapses it (remembered per browser) and the **Sessions** header button brings it back, with a count of running subagents while any run; on narrow screens the sidebar is a drawer opened from that button.

**Terminal.** The header's **Terminal** button (or Ctrl+`) opens a shell, your login shell (`$SHELL`, else zsh or sh), in the session's working directory, below the chat panes; drag its top edge to resize it. The shell keeps running while the panel is hidden and across page reloads, and reopening it replays the recent output (the last 256 KB). It ends when you close the session, when it exits (type `exit`; the panel then closes, as in VS Code), and when ouroboros quits; opening the panel again then starts a fresh one. The panel's restart button replaces the shell with a fresh one and keeps the panel open, in every tab showing the session. On a slow connection, what you type appears dimmed at the cursor until the shell echoes it (not in full-screen programs such as vim or less), and the header shows the round-trip latency. While the connection is down, typed input is queued (up to 8 KB) and sent after it reconnects. With `--remote` the terminal is available through the remote URL too, so anyone who has that URL gets a shell on this machine, with the same trust level as the agents.

The header has a view selector: **Builder**, **Simplifier** or **Split** (remembered per browser; Builder by default). While an agent works, a thin animated bar with a status line (thinking, writing, running a tool, waiting on subagents) sits at the bottom of its chat, just above the composer. In single view, a small pulsing dot on the other agent's button shows when it is working. In Split view both conversations show side by side (stacked on narrow screens); when exactly one agent is working its pane widens to about 70%, and when both or neither are working they share the width evenly.

Each conversation has a composer at the bottom (Enter sends, Shift+Enter or Option+Enter adds a line) that holds the model picker (models listed by each backend in use, plus a custom spec) and the effort picker (disabled for Antigravity, where effort is part of the model id). For a Claude builder, the model picker also ends with an **Implementers** entry: it opens a list of implementer models (same as builder, Fable, Opus, Sonnet, Haiku), then an effort slider, and the choice applies from the builder's next query. The picker is available between turns; to change the setting mid-turn or during a loop, use `/implementer`. The setting is saved with the session and becomes the folder's default for new sessions. Sending `/implementer` in the builder's composer shows the setting; `/implementer <model> [effort]` or `/implementer <effort>` changes it. `/model implementer <model>` there sets just the implementer model (its menu suggests the models once you type `implementer`), while a plain `/model <model>` sets the model of the agent whose composer it is typed in. The round button sends. While an agent's turn is running, the round button becomes a stop button (pressing Ctrl+C twice within two seconds does the same when focus is in that agent's pane, or nowhere in particular; on Windows and Linux it copies instead while text is selected) and the composer stays usable: Enter sends your message to the running turn (steering). Stopping interrupts whatever is running and denies any open permission request. A stopped agent keeps its conversation: send another message to carry on. After a stopped loop, **Continue loop** in the builder's header re-runs the interrupted step (telling the agent it was stopped) and then the remaining steps.

**Images.** You can attach images in either composer: the paperclip button opens a file picker, or paste an image (Cmd/Ctrl+V) into the text box, or drop image files onto the composer. Attached images show as thumbnails above the text, each with a remove button. PNG, JPEG, GIF and WebP are accepted, up to 5 MB each and 10 per message; a message may be images alone. They go with whatever the message does: a chat message, a loop start (only the build prompt gets them, not the later review and apply prompts), or a steering message (a queued steer's images go with the role's next prompt). Sent images appear above your message in the transcript; click one to see it full size (Escape or a click closes it). Claude receives them as base64 image blocks in the user message. An ACP agent receives them as image content blocks only if it reports `promptCapabilities.image` when it starts; otherwise the message is refused and the page shows an error saying that model does not accept images. Images that an agent or a tool returns (for example a screenshot tool's result) are shown in the transcript too. Like the rest of the transcript, images are kept in memory only.

The builder's composer also has a **Loop** toggle, the number of review rounds and a **Multi-commit** / **Pull request** / **Custom** selector for how the finished loop delivers its changes (same as `--finish`). With Loop on (the default), your message starts a loop: a build followed by review and apply rounds, then one more builder turn in which the builder commits the changes, opens the pull request, or (Custom) delivers them as your first prompt describes, which it is given again (skipped if the loop is stopped). With Loop off it is a plain message to the builder. The Loop switch is shared by every session of one launch: it starts on (or with the resumed session's value) and is not carried to other launches. Model, effort, implementer, rounds and finish choices apply to their own session; new sessions start from the launch's flags or the defaults. Sending `/review` in the builder's composer runs review and apply rounds on what the builder has already done in this session, with no build step. Sending `/mc` (or `/multi-commit`) or `/pr` there sets the finish selector to Multi-commit or Pull request for this session, without sending a message. Sending `/clear` in either composer starts a fresh conversation for both agents and clears their chat windows. Sending `/new` opens a new chat in the same folder; `/new <prompt>` also sends the prompt there as its first message. Sending `/tag` in the builder's composer asks the builder to create a git tag on the current commit, choosing the next version name itself; `/tag <name>` uses that name, and `/tag push` or `/tag push <name>` also pushes just that tag. If the push is declined (by the permission check, by you, or by the remote), the agent doesn't retry: it keeps the local tag and tells you the command to push it yourself.

Switching a role to a model on a different backend replaces that backend, so its conversation is lost. Claude agents run in auto mode, where a classifier approves safe tool calls; the requests it escalates appear in the conversation with Allow and Deny buttons. Chat is refused while a loop runs; outside a loop you can chat with one agent while the other is working.

Each tool call in the transcript can be expanded to show its input (the command for Bash, the old and new text for Edit, file paths, otherwise JSON) and its output; each subagent call appears inline where it was launched, as a block showing its name, its model and effort when known (for example "Sonnet · medium" for the builder's implementer, refined to the exact model, such as "Sonnet 5.5", once its replies report it; also shown on its sidebar row and its window's title bar), task and status (with a preview of its report once done) that expands into a scrolling window of its own transcript: its text, thinking, tool calls, messages and final report. The latest turn's top-level subagents are also listed in the sessions sidebar (see above). The **Tool details** header toggle turns these expanders off. Read calls always show the path being read on their one-line row (a run of consecutive Reads lists the file names), with or without tool details; expanding one shows only its output. When a summary folds a single call, expanding it shows that call's details directly instead of repeating its row.

Thinking is shown as it streams. Short thinking stays visible inline; once a block grows past about 600 characters or 8 lines it collapses behind a "Thinking" row with a one-line preview, which you can expand.


While an agent is working you can still send it a message (steering). It appears as a normal message bubble with a small status line under it. A Claude agent gets it inside the running turn, at its next step ("Sent mid-turn"). Antigravity can't take messages mid-turn, so the message is queued ("Queued for when this turn ends", shown with an outlined bubble) and prepended to its next prompt; after a plain chat turn a follow-up turn with the queued messages starts automatically (not after a stopped turn, and not inside a loop, where the next loop prompt carries them). Outside a loop a queued message has a **Send now** button: it interrupts the running turn and starts one with the queued messages straight away (or, after a stopped turn, just sends them). A queued message also has a **×** button that cancels it before it is delivered (its bubble is struck through and marked "Cancelled" in every tab and on replay). A Claude steer can't be cancelled: it is handed to the running turn as soon as you send it. Once delivered, the status reads "Sent". Sending any message scrolls its chat to the bottom and pins it there again, and consecutive messages of yours stack closely like in a chat app.

Only what you type appears as your messages; the prompts the loop builds for each agent (the review request, the suggestions handed to the builder, queued notes) are sent to the agents but not shown.

Tool calls show their full input and their result (long values truncated); when Claude spawns subagents, the latest turn's are also listed in the sessions sidebar under the current session (name, task, running/done/failed); select one to see its own messages and tool calls in place of the main transcript, and use "Main agent" to go back. A subagent's final report (Claude's `SubagentHandback` tool) shows as a **Report** card with the agent's name and the markdown-rendered report, collapsed when long. Antigravity does not report subagents, so none are listed for it. When Claude summarises a run of tool calls, the summary line replaces them in the transcript and the calls fold under it; Antigravity tool calls show agy's title for each call, updated as agy refines it.

When Claude asks you something (its `AskUserQuestion` tool), the question card is the only trace of that call in the transcript: there is no separate tool row. Once you submit, the card collapses to a read-only list of the questions and your answers follow as a chat message, one line per question (the question's header, then the chosen options, with your own text in place of "Other"); a dismissed card is marked Dismissed. This also shows on reload and in other tabs. If the questions were never shown as a card (for example with `--yolo`), they appear read-only where the call was made.

Assistant text streams in smoothly: incoming text is buffered and revealed a few words per frame with a soft fade-in, catching up quickly when far behind. New transcript items ease in. Both are turned off with the system's reduced-motion setting, and history shown on reload appears at once.

The transcript is kept in memory (bounded), so reloading the page or opening a second tab shows it again. The transcript is not written to disk (only the session ids used by `--resume` are).

### Feedback

Claude agents (builder and simplifier, but not /btw side chats) have a `submit_feedback` tool (`mcp__harness__submit_feedback`) for reporting problems with the harness itself rather than with your project: a missing or failing tool, a confusing or contradictory instruction, a permission that blocked legitimate work, or a concrete improvement. Each entry has a category (limitation, bug, friction or improvement), a title, details and an optional suggestion. Subagents (the builder's `implementer`, built-in ones such as `general-purpose`, and any a fork adds) inherit the tool; their entries are recorded under the parent's role with the subagent's type and, when known, its model, shown as for example "Builder › implementer · claude:sonnet". The tool never raises a permission prompt, and the agent carries on with its task after filing. The **Feedback** button at the bottom of the sessions sidebar opens a panel listing the entries and shows a badge when new ones arrive. Entries are saved locally to `~/.ouroboros/feedback.jsonl` (one JSON object per line, shared by every ouroboros process) and are never sent anywhere. Antigravity agents cannot file feedback yet.

## How the loop works

1. The builder gets the task. A Claude builder plans and orchestrates: it reads enough of the code to understand the task, asks you clarifying questions (AskUserQuestion) if something important is ambiguous, and outlines in the chat the solution it will build (approach, files, how the work is split) without waiting for approval. It then delegates the implementation to `implementer` subagents (Sonnet at medium effort by default; see `--implementer-model` and `--implementer-effort`, or **Implementers** in the builder's model picker on the page), several in parallel when the pieces are independent, makes trivial edits itself, and checks what they report against the diff before it finishes. A plain message to the builder with Loop off works the same way.
2. The simplifier gets the task and the builder's final message, is told to inspect the actual files and diff itself (as a Claude agent it can run read-only git commands such as `git diff` and `git log`, also as `git -C <dir> …` for a directory inside the session's directory, so a session started at the root can read any repository below it and one opened in a subdirectory only its own, and read-only GitHub CLI commands such as `gh pr view` and GET-only `gh api`, so it can read a pull request or review the task links to, alone or chained with `&&`, `||` or `;`, and no other shell commands). It first checks the change for correctness (as a Claude agent, through at least one read-only `reviewer` subagent that checks correctness before simplifications), then looks for behaviour-preserving simplifications, and replies with a numbered list of bugs (file, failure scenario, fix) and one of simplifications (file, change, reason), or exactly `NO_SUGGESTIONS` if there are neither.
3. If there are findings, the builder receives them verbatim, fixes the bugs it confirms are real, implements the simplifications it agrees with, skips any simplification that would change behaviour, re-runs the project's checks, and lists what it applied and skipped.
4. Steps 2 and 3 repeat up to the round limit. The loop stops early when the simplifier has no findings or a turn is interrupted.

## Model specs

- `claude:<id>`, for example `claude:claude-opus-5-5`, uses the Claude Agent SDK.
- `agy:<id>`, for example `agy:gemini-4-neon-medium`, uses Antigravity over ACP. `agy models` lists the ids; the effort is part of the id.
- A bare id goes to Antigravity if it starts with `gemini-`, otherwise to Claude.

## Environment variables

- `OUROBOROS_ACP_CMD`: the command that starts the ACP server, instead of the bundled `antigravity-acp`; for example `agy acp`.
- `OUROBOROS_HOME`: the base directory for saved sessions and the settings file (global keep-awake options only), instead of `~/.ouroboros`. Embedders get the same `<APP>_HOME` convention from `appHome(appName)`.
- `OUROBOROS_SESSIONS_DIR`: where saved sessions for `--resume` go, instead of `<home>/sessions`.
- `OUROBOROS_SETTINGS_FILE`: the global settings file (keep-awake options only), instead of `<home>/settings.json`.
- `OUROBOROS_FEEDBACK_FILE`: where agents' harness feedback is appended, instead of `<home>/feedback.jsonl`.
- `OUROBOROS_DEBUG`: set to show backend debug output, including the ACP server's stderr.

## Packages

The code is split into three Bun workspace packages, published to GitHub Packages. They ship TypeScript source and run on Bun with no compile step.

| Package | Directory | Contents |
| --- | --- | --- |
| `@zolbooo/ouroboros-protocol` | `packages/protocol` | Types, session events and pure helpers shared by the server and the page. No Bun, node or DOM imports. |
| `@zolbooo/ouroboros-server` | `packages/server` | Sessions, the builder/simplifier loop, the Claude and ACP backends, persistence, settings and the HTTP/WebSocket server (`startServer`). Needs Bun 1.3 or later. Re-exports the protocol. |
| `@zolbooo/ouroboros-web` | `packages/web` | The browser UI: its Vite source (`src/`, `index.html`) and the built `dist/`. `webDir` is the path of `dist`. |

The root package (`src/`) is the `ouroboros` CLI; it is not published. Server tests live in `packages/server/test`; `bun run test` runs every test in the repository.

### Releasing

Run `bun run version:set x.y.z` to set the version of the root and every package, commit, then tag `vx.y.z` and push the tag. The Packages workflow checks that the tag matches every package version, then publishes protocol, server and web in that order, skipping any version already published; the Release workflow builds the executable. `bun run publish:packages --dry-run` shows what would be published.

## Using the packages in a fork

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

See `src/index.ts` for the full setup (saved sessions, settings, feedback, the wake lock and titles). Without `webDir` the server still runs its WebSocket API, but `/` answers that the web UI is not built.

To build a custom UI, depend on `@zolbooo/ouroboros-web` and `vite`, and import the modules you want from `@zolbooo/ouroboros-web/src/*` (for example `@zolbooo/ouroboros-web/src/main.ts`). Copy `@zolbooo/ouroboros-web/index.html` as a starting point: the modules look up the elements with the ids `top`, `modes`, `flash`, `conn`, `cwd`, `sessions` and `panes`. Each UI module wires itself to the page when first imported, so import it once per page. Build with Vite and pass the output directory as `webDir`. The types the page and server exchange are in `@zolbooo/ouroboros-protocol`.

`@zolbooo/ouroboros-acp` depends on `antigravity-acp`, whose package ships a `bin/agy` that can shadow the real `agy` CLI in `node_modules/.bin`. Remove it after install, as this repository does with `"postinstall": "rm -f node_modules/antigravity-acp/bin/agy"`.

## Notes

- Each chat box shows how much of the agent's context window the conversation uses (hover or focus it for a breakdown: for Claude, what fills the window by category, such as system prompt, tools and messages, as of the end of the last turn, else the last response's cached, uncached and output tokens); it turns clay at 70% and red at 90%. Claude reports it from the main agent's last response (subagents excluded) against the window the SDK reports for the model (1M for `[1m]` models); ACP agents show it only if they send `usage_update`. It resets on `/clear` and drops after a compaction.
- The Claude builder plans the work itself (asking clarifying questions when needed and outlining the solution), delegates the implementation to `implementer` subagents (Sonnet at medium effort by default, configurable), and reviews what they report against the code.
- antigravity-acp always runs `agy` with its permission prompts skipped. If you choose an agy model as the builder, its tool calls are not gated by this harness's permission prompts. As the simplifier it runs in agy's read-only plan mode.
- The agents can run shell commands, so the page is protected from other websites: the server binds to `127.0.0.1`, refuses requests whose `Host` is not that launch's random `<label>.localhost:<port>`, `127.0.0.1:<port>` or `localhost:<port>` (the last two keep a stable origin for drafts and preferences saved in the browser), or, with `--remote`, `<machine>.<tailnet>.ts.net:<port>` with an `https://` origin (reached only through the local `tailscale serve`, and the same token is required), refuses WebSocket connections from other origins, and requires the random token generated at each launch (it is part of the printed URL).
