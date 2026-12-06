# CLI options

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
| `--remote` | Also serve the page to your tailnet over HTTPS through `tailscale serve`, for a phone; prints the URL and a QR code. See [Remote access](./remote-access) |
| `-r`, `--resume <id>` | Resume a saved workspace (every session of a launch, printed on exit) or a single saved session. For a session (a workspace's first one): both agents' conversations, models, effort, rounds and working directory, plus the implementer settings, finish mode and Loop on/off. A session opened in a workspace resumes under its original launch directory, so the other workspaces stay available. Flags given alongside override the saved settings (`--cwd` makes the given directory the launch directory; the session keeps its saved directory if it is inside it, otherwise the given directory becomes the session's too); a role whose backend kind or cwd changes starts a new conversation |
| `--yolo` | Skip permission prompts |
| `--open` | Open the browser at startup (or press `b` while running) |
| `-v`, `--version` | Print the version and exit |
| `-h`, `--help` | Show help |

