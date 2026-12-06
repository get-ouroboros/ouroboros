# Ouroboros

A small coding-agent harness with a local web UI. Its main feature is the builder loop: a builder agent writes the code, a simplifier agent reviews the result, first for correctness and then for simplifications, without editing anything, and the builder then fixes the bugs it confirms and implements the simplifications it agrees with. You can also chat with either agent directly, and the output of both is streamed live, one at a time or side by side.

## Install

```sh
curl -fsSL https://zolbooo.github.io/ouroboros/install.sh | sh
```

macOS on Apple Silicon. To run from source, see [Getting started](https://zolbooo.github.io/ouroboros/guide/getting-started).

## Quick start

```sh
ouroboros                       # start the server and print the page URL
ouroboros "fix the flaky test"  # start the loop with a task
ouroboros --remote              # also serve the page to your phone through Tailscale
```

## Documentation

Full documentation is at <https://zolbooo.github.io/ouroboros/>:

- [Getting started](https://zolbooo.github.io/ouroboros/guide/getting-started)
- [CLI options](https://zolbooo.github.io/ouroboros/guide/cli)
- [How the loop works](https://zolbooo.github.io/ouroboros/guide/loop)
- [Embedding the packages](https://zolbooo.github.io/ouroboros/reference/embedding)

## Development

```sh
bun install
bun run build
bun run test
bun run docs:dev   # the documentation site
```
