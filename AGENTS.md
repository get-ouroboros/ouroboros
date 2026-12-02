# Agent instructions

## Package manager and runtime

Use **Bun only** in this repository.

- Install dependencies with `bun install`; add/remove them with `bun add` / `bun remove`.
- Run scripts with `bun run <script>`, tests with `bun test`, and one-off tools with `bunx`.
- Do not use npm, pnpm, yarn, or npx, and do not commit their lockfiles or config
  (`package-lock.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `yarn.lock`).
  `bun.lock` is the only lockfile.
