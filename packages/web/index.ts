// The built web UI (`bun run build` in this package), to pass to startServer as `webDir`.

import { fileURLToPath } from "node:url";

export const webDir = fileURLToPath(new URL("./dist", import.meta.url));
