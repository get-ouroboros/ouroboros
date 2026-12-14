// Loads the package's public entries in the order given on the command line, in a page built from index.html, and
// prints "ok". Run in its own process by entries.test.ts, so module evaluation order is real (no mocks, no cache).

import { GlobalRegistrator } from "@happy-dom/global-registrator";

const html = await Bun.file(new URL("../../index.html", import.meta.url)).text();
GlobalRegistrator.register({ url: "http://localhost:3000/?token=t&session=s1" });
// Without its module script: the entries are imported below instead.
document.write(html.replace(/<script[\s\S]*?<\/script>/g, ""));
const entries: Record<string, string> = { page: "../../src/main.ts", extend: "../../src/extendApi.ts", ui: "../../src/ui.ts" };
for (const name of process.argv.slice(2)) await import(entries[name]!);
console.log("ok");
process.exit(0);
