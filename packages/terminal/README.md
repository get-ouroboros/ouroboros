# @get-ouroboros/ouroboros-terminal

The opt-in terminal for [Ouroboros](https://get-ouroboros.github.io/): a login shell per working directory on the server, an xterm panel in the web UI, and a reusable xterm view for apps with their own terminals. Without this package a server has no shells and the page shows no Terminal button and no Run/Paste buttons on code blocks. See the [Terminal guide](https://get-ouroboros.github.io/guide/terminal.html) and [Embedding](https://get-ouroboros.github.io/reference/embedding.html).

## Exports

- `./server`: `terminalExtension({ shell? })`, a `ServerExtension` for `startServer({ extensions: [...] })`. It runs one shell per working directory (and owner) in a PTY, shared by the sessions in it; `shell` is an argv that replaces the login shell (`$SHELL -l`). It sends `{ type: "termAvailable" }` on every connect. Also exports `TerminalManager` and the protocol types.
- `./web`: importing it registers the terminal panel with the web UI (through `@get-ouroboros/ouroboros-client` and `@get-ouroboros/ouroboros-web/extend`), before or after the page (`@get-ouroboros/ouroboros-web/page`). It stays dormant until the server sends `termAvailable`, so one page also works against a server without the extension.
- `./protocol`: the messages the panel and server exchange (`termOpen`, `termDetach`, `termInput`, `termResize`, `termKill`, `termRestart`, `termData`, `termExit`, `termAvailable`).
- `./web/view`: the xterm view the panel is built on, usable on its own (below).

```ts
import { terminalExtension } from "@get-ouroboros/ouroboros-terminal/server";
startServer({ sessions, webDir, extensions: [terminalExtension()] });
```

```ts
import "@get-ouroboros/ouroboros-terminal/web";
import "@get-ouroboros/ouroboros-web/page";
```

## `./web/view`

A transport-agnostic xterm view for terminals that are not the server shell, for example terminal widgets in a chat transcript attached to a PTY in a Linux VM running in a Web Worker. Importing it has no side effects: it does not register the panel, does not touch the web package's `extend` and imports nothing from `@get-ouroboros/ouroboros-web`. Load it lazily to keep xterm out of the main bundle:

```ts
const { createTerminalView } = await import("@get-ouroboros/ouroboros-terminal/web/view");

const view = createTerminalView(container, {
	onData: (d) => pty.write(new TextEncoder().encode(d)),
	onResize: ({ cols, rows }) => pty.resize(cols, rows),
});
pty.onOutput((bytes) => view.write(bytes));
// when the widget unmounts:
view.dispose();
```

`container` is any element with a size; several views can live on one page.

```ts
createTerminalView(container: HTMLElement, options?: TerminalViewOptions): TerminalView
terminalTheme(): { fontFamily: string; theme: ITheme } // the panel's theme from the page's CSS tokens (--sunken, --text, --clay, --mono, ...)
```

`TerminalViewOptions` (all optional):

| Option | Default | |
| --- | --- | --- |
| `onData(data: string)` | | Typed input, pastes and xterm's replies to queries. |
| `onBinary(data: string)` | | Binary input (xterm's `onBinary`). |
| `onResize({ cols, rows })` | | The size changed. |
| `passKey(ev: KeyboardEvent): boolean` | | Return true for keys left to the page's own shortcuts instead of the terminal (the panel passes `` Ctrl+` `` and `Cmd+J`). |
| `fontSize` | `13` | |
| `scrollback` | `5000` | |
| `cursorBlink` | `true` | |
| `readOnly` | `false` | |
| `shouldFit(): boolean` | always | Gates the automatic fit on container resize. |

`TerminalView`:

- `terminal`: the xterm `Terminal`, for anything not wrapped; `element`: the view's root element; `cols`, `rows`: the current size.
- `write(data: string | Uint8Array, callback?)`: output to show.
- `resize()`: fit to the container now.
- `focus()`.
- `clear()`: clears the screen and scrollback and keeps the prompt line (what `Cmd+K` does).
- `reset()`: xterm's `reset()`, with the cursor shown again (xterm's own keeps a program's hidden cursor).
- `dispose()`: idempotent.

It follows the page's light and dark theme live, takes its font from `--mono`, refits when the container resizes (`ResizeObserver`), clears locally on `Cmd+K`, and sends `ESC b` / `ESC f` for `Option+Left` / `Option+Right` in the normal buffer. xterm puts a `.xterm` element in the container; the web UI's sidebar leaves its shortcuts (such as `Ctrl+N`) to a focused element inside `.xterm`.

Predictive local echo and scrollback-replay gating stay in the panel, not in the view: they exist for the network round trip to the server shell and for its replay on attach. A view over a local PTY needs neither.

### CSP and cross-origin isolation

The view needs no `eval` and, for itself, no `'wasm-unsafe-eval'`: `script-src 'self'` is enough. xterm inserts `<style>` elements, so `style-src` needs `'unsafe-inline'` (the default page policy of the Ouroboros server has it). Under Vite the `xterm.css` import becomes a stylesheet of the lazy chunk.

It loads nothing cross-origin and needs no `SharedArrayBuffer`, so it works on a page with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` or `require-corp`, which `startServer`'s `pageHeaders` can set.
