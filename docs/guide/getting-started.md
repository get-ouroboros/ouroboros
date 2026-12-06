# Getting started

A small coding-agent harness with a local web UI. Its main feature is the builder loop: a builder agent writes the code, a simplifier agent reviews the result, first for correctness and then for simplifications, without editing anything, and the builder then fixes the bugs it confirms and implements the simplifications it agrees with. You can also chat with either agent directly, and the output of both is streamed live, one at a time or side by side.

## Prerequisites

- [Bun](https://bun.sh), only to run from source (the prebuilt executable bundles it)
- For Claude models (the Claude Agent SDK): a Claude Code login, or `ANTHROPIC_API_KEY` set
- For Antigravity models: `agy` 1.5.5 or newer installed and signed in (`agy update` upgrades it)

## Installing

Install the prebuilt executable with the installer:

```sh
curl -fsSL https://zolbooo.github.io/ouroboros/install.sh | sh
```

It supports macOS on Apple Silicon only and installs `ouroboros` to `~/.local/bin`. Set `OUROBOROS_VERSION` to pin a tag such as `v0.17.0`, and `OUROBOROS_INSTALL_DIR` to install somewhere else. The prebuilt binaries are attached to the [GitHub Releases](https://github.com/get-ouroboros/ouroboros/releases).

## Running from source

Install dependencies with `bun install`, then build the web UI with `bun run build` (`bun run start` builds first). Then run the CLI with `bun src/index.ts`, or run `bun link` once and use `ouroboros`. See [Running](./running) for what happens next and [CLI options](./cli) for the flags.

For the UI build setup, see [Development](/reference/development).
