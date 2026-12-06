// Prints the current commit as a JS string literal, for `bun build --define OUROBOROS_COMMIT=...` in `bun run compile`.

import { gitCommit } from "../src/version.ts";

console.log(JSON.stringify(process.env.OUROBOROS_COMMIT || (gitCommit() ?? "")));
