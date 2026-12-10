# Ouroboros

A small coding-agent harness with a local web UI. Its main feature is the builder loop: a builder agent writes the code, a simplifier agent reviews the result, first for correctness and then for simplifications, without editing anything, and the builder then fixes the bugs it confirms and implements the simplifications it agrees with. You can also chat with either agent directly, and the output of both is streamed live, one at a time or side by side.

## Install

```sh
curl -fsSL https://get-ouroboros.github.io/install.sh | sh
```

macOS on Apple Silicon and Linux x64 (glibc). To run from source, see [Getting started](https://get-ouroboros.github.io/guide/getting-started).

## Quick start

```sh
ouroboros                       # start the server and print the page URL
ouroboros "fix the flaky test"  # start the loop with a task
ouroboros rc                    # also serve the page to your phone through Tailscale
```

## Documentation

Full documentation is at <https://get-ouroboros.github.io/>:

- [Getting started](https://get-ouroboros.github.io/guide/getting-started)
- [CLI options](https://get-ouroboros.github.io/guide/cli)
- [How the loop works](https://get-ouroboros.github.io/guide/loop)
- [Embedding the packages](https://get-ouroboros.github.io/reference/embedding)

## Development

```sh
bun install
bun run build
bun run test
bun run install-dev   # put a dev `ouroboros` on PATH
bun run docs:dev   # the documentation site
```

The documentation lives in [get-ouroboros/get-ouroboros.github.io](https://github.com/get-ouroboros/get-ouroboros.github.io), checked out here as the `docs` submodule. Clone with `--recurse-submodules` (or run `git submodule update --init`) and run `bun install --cwd docs` before `bun run docs:dev`. Commit and push docs changes in the submodule first, then commit the updated `docs` pointer here; pushing the site repository's `main` deploys the site.
