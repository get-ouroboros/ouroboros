// Generates build/entry.ts, the entry point of the single-file executable (`bun run compile`).
// See writeCompileEntry in @zolbooo/ouroboros-server.

import { ACP_SERVERS } from "@zolbooo/ouroboros-acp";
import { writeCompileEntry } from "@zolbooo/ouroboros-server/compile-entry";

const root = `${import.meta.dir}/..`;
const files = await writeCompileEntry({ entry: `${root}/src/index.ts`, webDir: `${root}/packages/web/dist`, outFile: `${root}/build/entry.ts`, servers: ACP_SERVERS });
console.log(`build/entry.ts: embedded ${files.length} web files`);
