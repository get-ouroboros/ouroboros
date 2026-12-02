import { defineConfig } from "vite";

// Built into dist (packages/web/dist), which the server (packages/server/src/server.ts) serves. No inline scripts, so the CSP stays strict.
export default defineConfig({
	root: import.meta.dirname,
	css: {
		// *.module.css files are scoped per component; short hashed names in the build.
		modules: { generateScopedName: process.env.NODE_ENV === "production" ? "_[hash:base64:6]" : "[name]_[local]_[hash:base64:4]" },
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		modulePreload: { polyfill: false },
		// CSS is split per JS chunk: the entry's CSS loads with the page, lazily loaded parts (the image viewer)
		// bring their own stylesheet when first used.
		cssCodeSplit: true,
	},
});
