// Types for vite-config.js.
import type { UserConfig } from "vite";

export interface WebConfigOptions {
	/** The directory holding index.html. */
	root: string;
	/** Where the build goes, relative to root (or absolute); default "dist". */
	outDir?: string;
}

/** Vite configuration for a page built on the web UI. No inline scripts, so the server's CSP stays strict. */
export declare function defineWebConfig(options: WebConfigOptions): UserConfig;
