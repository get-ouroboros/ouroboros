# Security notes

- agy runs through its built-in ACP server (`agy acp`) and asks this harness before it runs commands or edits files: as the builder, you approve those in the harness's permission prompts (unless `--yolo`), and the agent runs in agy's `auto` mode. As the simplifier it runs in agy's read-only plan mode, and only read-only commands are allowed.
- The agents can run shell commands, so the page is protected from other websites: the server binds to `127.0.0.1`, refuses requests whose `Host` is not that launch's random `<label>.localhost:<port>`, `127.0.0.1:<port>` or `localhost:<port>` (the last two keep a stable origin for drafts and preferences saved in the browser), or, with `--remote`, `<machine>.<tailnet>.ts.net:<port>` with an `https://` origin (reached only through the local `tailscale serve`, and the same token is required), refuses WebSocket connections from other origins, and requires the random token generated at each launch (it is part of the printed URL).

