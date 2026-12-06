import { defineConfig } from "vitepress";

export default defineConfig({
	base: "/ouroboros/",
	title: "Ouroboros",
	description: "Coding-agent harness with a local web UI and a builder/simplifier loop",
	cleanUrls: true,
	lastUpdated: true,
	appearance: true,
	head: [["link", { rel: "icon", type: "image/svg+xml", href: "/ouroboros/favicon.svg" }]],
	themeConfig: {
		nav: [
			{ text: "Guide", link: "/guide/getting-started", activeMatch: "/guide/" },
			{ text: "Reference", link: "/reference/packages", activeMatch: "/reference/" },
			{ text: "Releases", link: "https://github.com/get-ouroboros/ouroboros/releases" },
		],
		sidebar: {
			"/guide/": [
				{
					text: "Introduction",
					items: [
						{ text: "Getting started", link: "/guide/getting-started" },
						{ text: "Running", link: "/guide/running" },
						{ text: "CLI options", link: "/guide/cli" },
						{ text: "Remote access", link: "/guide/remote-access" },
						{ text: "Updates", link: "/guide/updates" },
					],
				},
				{
					text: "The web UI",
					items: [
						{ text: "Overview", link: "/guide/web-ui" },
						{ text: "Composer and commands", link: "/guide/composer" },
						{ text: "Transcript", link: "/guide/transcript" },
						{ text: "Terminal", link: "/guide/terminal" },
						{ text: "Feedback", link: "/guide/feedback" },
					],
				},
				{
					text: "Concepts",
					items: [
						{ text: "How the loop works", link: "/guide/loop" },
						{ text: "Model specs", link: "/guide/models" },
						{ text: "Environment variables", link: "/guide/configuration" },
						{ text: "Security notes", link: "/guide/security" },
					],
				},
			],
			"/reference/": [
				{
					text: "Reference",
					items: [
						{ text: "Packages", link: "/reference/packages" },
						{ text: "Using the packages in a fork", link: "/reference/embedding" },
						{ text: "Development", link: "/reference/development" },
					],
				},
			],
		},
		search: { provider: "local" },
		socialLinks: [{ icon: "github", link: "https://github.com/get-ouroboros/ouroboros" }],
		editLink: {
			pattern: "https://github.com/get-ouroboros/ouroboros/edit/main/docs/:path",
			text: "Edit this page on GitHub",
		},
		footer: { message: "Released under the Apache License 2.0.", copyright: "Ouroboros" },
	},
});
