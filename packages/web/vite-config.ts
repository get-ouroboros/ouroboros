// The web UI's Vite settings as a helper, so an app that builds its own page (its index.html and entry file
// importing "@zolbooo/ouroboros-web/src/main.ts") gets the same CSS-module naming and build options:
//
//   // vite.config.ts
//   import { defineWebConfig } from "@zolbooo/ouroboros-web/vite-config";
//   export default defineWebConfig({ root: import.meta.dirname, outDir: "dist" });

import { defineConfig, type UserConfig } from "vite";

export interface WebConfigOptions {
	/** The directory holding index.html. */
	root: string;
	/** Where the build goes, relative to root (or absolute); default "dist". */
	outDir?: string;
}

/** Vite configuration for a page built on the web UI. No inline scripts, so the server's CSP stays strict. */
export function defineWebConfig({ root, outDir = "dist" }: WebConfigOptions): UserConfig {
	return defineConfig({
		root,
		css: {
			// *.module.css files are scoped per component; short hashed names in the build.
			modules: { generateScopedName: process.env.NODE_ENV === "production" ? "_[hash:base64:6]" : "[name]_[local]_[hash:base64:4]" },
		},
		build: {
			outDir,
			emptyOutDir: true,
			modulePreload: { polyfill: false },
			// CSS is split per JS chunk: the entry's CSS loads with the page, lazily loaded parts (the image viewer)
			// bring their own stylesheet when first used.
			cssCodeSplit: true,
		},
	});
}
