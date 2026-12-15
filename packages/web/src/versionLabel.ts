/**
 * The sidebar's version label. `full` is the version the server sent (`startServer`'s `version` option) and always
 * wins. Without it, Ouroboros shows its package version; a host with its own name shows just the name, since this
 * package's version isn't the host's. A dev build's version starts with its commit ("37e8d64 (dev)"), which gets no "v".
 */
export function versionText(name: string, packageVersion: string, full?: string): string {
	if (full) return `${name} ${/^\d+\./.test(full) ? "v" : ""}${full}`;
	return name === "Ouroboros" ? `Ouroboros v${packageVersion}` : name;
}
