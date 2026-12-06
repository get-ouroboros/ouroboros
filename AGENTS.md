# Agent instructions

## Package manager and runtime

Use **Bun only** in this repository.

- Install dependencies with `bun install`; add/remove them with `bun add` / `bun remove`.
- Run scripts with `bun run <script>`, tests with `bun test`, and one-off tools with `bunx`.
- Do not use npm, pnpm, yarn, or npx, and do not commit their lockfiles or config
  (`package-lock.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `yarn.lock`).
  `bun.lock` is the only lockfile.

## Before committing

Make sure `bun run lint` passes with no errors before every commit. Fix what it reports (`bun run lint:fix`
handles the automatic fixes); don't commit with lint red.

## Documentation

`docs/` is a git submodule: the site repository
[get-ouroboros/get-ouroboros.github.io](https://github.com/get-ouroboros/get-ouroboros.github.io), which deploys
<https://get-ouroboros.github.io/> when its `main` is pushed. Commit docs changes inside `docs/` (in that
repository) first, then commit the updated `docs` submodule pointer here.
