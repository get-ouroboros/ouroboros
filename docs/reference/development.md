# Development

## Building the UI

Build the web UI with `bun run build` (`bun run start` builds first; `bun run dev:web` rebuilds on change). The UI is a Vite + TypeScript project in `packages/web/`; the server serves its build output from `packages/web/dist`. Styles are CSS Modules (`*.module.css`) next to the component that uses them; `packages/web/src/global.css` holds only the theme tokens, the reset and bare-element defaults.

## Tests, types and lint

Server tests live in `packages/server/test`; `bun run test` runs every test in the repository. `bun run typecheck` type-checks the root project and `packages/web`, and `bun run lint` runs oxlint (`bun run lint:fix` applies fixes). To work on this documentation site, run `bun run docs:dev`; `bun run docs:build` builds it.

## Releasing

Run `bun run version:set x.y.z` to set the version of the root and every package, commit, then tag `vx.y.z` and push the tag. The Packages workflow checks that the tag matches every package version, then publishes protocol, server and web in that order, skipping any version already published; the Release workflow sets the same version from the tag before building the executable, so the executable's `--version` matches its tag (the update check compares them). `bun run publish:packages --dry-run` shows what would be published.

