# Security notes

- antigravity-acp always runs `agy` with its permission prompts skipped. If you choose an agy model as the builder, its tool calls are not gated by this harness's permission prompts. As the simplifier it runs in agy's read-only plan mode.
- The agents can run shell commands, so the page is protected from other websites: the server binds to `127.0.0.1`, refuses requests whose `Host` is not that launch's random `<label>.localhost:<port>`, `127.0.0.1:<port>` or `localhost:<port>` (the last two keep a stable origin for drafts and preferences saved in the browser), or, with `--remote`, `<machine>.<tailnet>.ts.net:<port>` with an `https://` origin (reached only through the local `tailscale serve`, and the same token is required), refuses WebSocket connections from other origins, and requires the random token generated at each launch (it is part of the printed URL).

