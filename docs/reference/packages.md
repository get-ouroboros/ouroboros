# Packages

The code is split into three Bun workspace packages, published to GitHub Packages. They ship TypeScript source and run on Bun with no compile step.

| Package | Directory | Contents |
| --- | --- | --- |
| `@get-ouroboros/ouroboros-protocol` | `packages/protocol` | Types, session events and pure helpers shared by the server and the page. No Bun, node or DOM imports. |
| `@get-ouroboros/ouroboros-server` | `packages/server` | Sessions, the builder/simplifier loop, the Claude and ACP backends, persistence, settings and the HTTP/WebSocket server (`startServer`). Needs Bun 1.3 or later. Re-exports the protocol. |
| `@get-ouroboros/ouroboros-web` | `packages/web` | The browser UI: its Vite source (`src/`, `index.html`) and the built `dist/`. `webDir` is the path of `dist`. |

The root package (`src/`) is the `ouroboros` CLI; it is not published. Server tests live in `packages/server/test`; `bun run test` runs every test in the repository.

