/**
 * The sidebar's version label. `full` is the version the server sent (`startServer`'s `version` option) and always
 * wins. Without it, Ouroboros shows its package version; a host with its own name shows just the name, since this
 * package's version isn't the host's.
 */
export function versionText(name: string, packageVersion: string, full?: string): string {
	if (full) return `${name} v${full}`;
	return name === "Ouroboros" ? `Ouroboros v${packageVersion}` : name;
}
