<script setup lang="ts">
import { ref } from "vue";
import { withBase } from "vitepress";

const installCmd = "curl -fsSL https://zolbooo.github.io/ouroboros/install.sh | sh";
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

async function copy() {
	try {
		await navigator.clipboard.writeText(installCmd);
		copied.value = true;
		clearTimeout(timer);
		timer = setTimeout(() => (copied.value = false), 1800);
	} catch {
		/* clipboard unavailable: the command stays selectable */
	}
}

// Loop diagram geometry: three stations on a ring, arcs between them.
const C = 200;
const R = 128;
const GAP = 19;
const stations = [
	{ key: "build", label: "Build", sub: "builder", angle: -90, who: "b" },
	{ key: "review", label: "Review", sub: "simplifier", angle: 30, who: "s" },
	{ key: "apply", label: "Apply", sub: "builder", angle: 150, who: "b" },
].map((s) => ({
	...s,
	x: C + R * Math.cos((s.angle * Math.PI) / 180),
	y: C + R * Math.sin((s.angle * Math.PI) / 180),
}));
const pt = (deg: number) => {
	const r = (deg * Math.PI) / 180;
	return `${(C + R * Math.cos(r)).toFixed(1)} ${(C + R * Math.sin(r)).toFixed(1)}`;
};
const arcs = stations.map((s, i) => {
	const next = stations[(i + 1) % stations.length];
	const end = next.angle + (i === stations.length - 1 ? 360 : 0);
	return { who: s.who, d: `M ${pt(s.angle + GAP)} A ${R} ${R} 0 0 1 ${pt(end - GAP)}` };
});

const features = [
	{
		kicker: "Two agents",
		title: "Watch both think, and step in whenever you like.",
		body: "Builder, Simplifier and Split views stream each agent live, side by side. Send a steering message mid-turn: a Claude agent picks it up at its next step, others queue it for the next turn.",
		link: "/guide/web-ui",
		cta: "The web UI",
	},
	{
		kicker: "Sessions",
		title: "Many projects, one server, nothing lost.",
		body: "Run several sessions across folders from one window. Quit, come back, and resume the whole workspace with ouroboros --resume.",
		link: "/guide/running",
		cta: "Running Ouroboros",
	},
	{
		kicker: "Remote",
		title: "Check on a long run from your phone.",
		body: "Start with --remote to serve over Tailscale and scan the QR code. Same UI, same session, from the couch.",
		link: "/guide/remote-access",
		cta: "Remote access",
	},
	{
		kicker: "Shipping",
		title: "When the rounds are done, it commits.",
		body: "Choose atomic commits, a pull request, or your own instructions. /review, /pr and /tag are there when you want to drive the last mile yourself.",
		link: "/guide/loop",
		cta: "How the loop works",
	},
	{
		kicker: "Local-first",
		title: "The harness runs on your machine.",
		body: "The server binds to 127.0.0.1 on a random .localhost hostname and requires a per-launch token. There is no hosted Ouroboros service in between.",
		link: "/guide/security",
		cta: "Security notes",
	},
];
</script>

<template>
	<div class="ob">
		<section class="hero">
			<div class="hero-copy">
				<p class="eyebrow">Ouroboros</p>
				<h1>
					One agent builds.<br />
					Another <em>reads it back</em>.
				</h1>
				<p class="lede">
					A builder writes the code. A simplifier reviews it for bugs, then for needless complexity.
					The builder fixes what is real and keeps what is simpler. Round after round, then it commits.
				</p>
				<p class="sub">
					A coding-agent harness with a local web UI. Claude builds; Antigravity (or any model you
					choose) reviews, read-only.
				</p>

				<div class="install">
					<code><span class="prompt" aria-hidden="true">$</span>{{ installCmd }}</code>
					<button type="button" class="copy" :class="{ done: copied }" @click="copy">
						{{ copied ? "Copied" : "Copy" }}
					</button>
					<span class="sr" role="status" aria-live="polite">{{ copied ? "Copied to clipboard" : "" }}</span>
				</div>
				<p class="platform">macOS · Apple Silicon</p>

				<div class="actions">
					<a class="btn primary" :href="withBase('/guide/getting-started')">Get started</a>
					<a class="btn" href="https://github.com/get-ouroboros/ouroboros">GitHub</a>
				</div>
			</div>

			<figure class="loop" aria-label="The loop: the builder builds, the simplifier reviews, the builder applies, repeat for N rounds, then commit">
				<svg viewBox="0 0 400 400" role="img" aria-hidden="true">
					<defs>
						<marker id="ob-arrow-b" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="7" markerHeight="7" orient="auto">
							<path d="M1 1 L8 5 L1 9 Z" class="fill-b" />
						</marker>
						<marker id="ob-arrow-s" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="7" markerHeight="7" orient="auto">
							<path d="M1 1 L8 5 L1 9 Z" class="fill-s" />
						</marker>
					</defs>
					<circle :cx="C" :cy="C" :r="R + 34" class="halo" />
					<path
						v-for="(a, i) in arcs"
						:key="i"
						:d="a.d"
						class="arc"
						:class="a.who === 'b' ? 'stroke-b' : 'stroke-s'"
						:marker-end="`url(#ob-arrow-${a.who})`"
					/>
					<g v-for="s in stations" :key="s.key">
						<circle :cx="s.x" :cy="s.y" r="40" class="node" :class="s.who === 'b' ? 'stroke-b' : 'stroke-s'" />
						<text :x="s.x" :y="s.y - 1" class="node-title">{{ s.label }}</text>
						<text :x="s.x" :y="s.y + 15" class="node-sub" :class="s.who === 'b' ? 'fill-b' : 'fill-s'">{{ s.sub }}</text>
					</g>
					<text :x="C" :y="C - 4" class="center-big">× N</text>
					<text :x="C" :y="C + 16" class="center-sub">rounds</text>
					<g class="commit">
						<path :d="`M ${C} ${C + 150} L ${C} ${C + 164}`" class="stem" />
						<rect :x="C - 44" :y="C + 164" width="88" height="28" rx="14" class="pill" />
						<text :x="C" :y="C + 182" class="pill-text">commit</text>
					</g>
				</svg>
				<figcaption>
					<span class="key b"></span>builder
					<span class="key s"></span>simplifier
				</figcaption>
			</figure>
		</section>

		<section class="features">
			<article v-for="f in features" :key="f.kicker" class="feature">
				<p class="kicker">{{ f.kicker }}</p>
				<h2>{{ f.title }}</h2>
				<p>{{ f.body }}</p>
				<a :href="withBase(f.link)">{{ f.cta }} <span aria-hidden="true">→</span></a>
			</article>
		</section>

		<section class="quick">
			<h2>Three lines to a first run</h2>
			<pre><code><span class="c"># install</span>
<span class="p">$</span> {{ installCmd }}
<span class="c"># then, in a repository</span>
<span class="p">$</span> cd your-project
<span class="p">$</span> ouroboros "add dark mode to the settings page"</code></pre>
			<p class="note">
				You need a Claude Code login or <code>ANTHROPIC_API_KEY</code>, plus <code>agy</code> signed in for
				Antigravity models.
			</p>
		</section>

		<section class="cta">
			<h2>Read the guide, or grab a release.</h2>
			<div class="actions">
				<a class="btn primary" :href="withBase('/guide/getting-started')">Documentation</a>
				<a class="btn" href="https://github.com/get-ouroboros/ouroboros/releases">Releases</a>
			</div>
		</section>
	</div>
</template>

<style scoped>
.ob {
	--clay: var(--vp-c-brand-1);
	--blue: var(--ob-blue);
	--ink: var(--vp-c-text-1);
	--muted: var(--vp-c-text-2);
	--line: var(--vp-c-divider);
	--serif: var(--vp-font-serif);
	max-width: 1120px;
	margin: 0 auto;
	padding: 0 24px 96px;
	color: var(--ink);
}
.sr {
	position: absolute;
	width: 1px;
	height: 1px;
	overflow: hidden;
	clip: rect(0 0 0 0);
}

/* hero */
.hero {
	display: grid;
	grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
	gap: 48px;
	align-items: center;
	padding: 72px 0 64px;
}
.eyebrow {
	margin: 0 0 18px;
	font-size: 13px;
	font-weight: 600;
	letter-spacing: 0.14em;
	text-transform: uppercase;
	color: var(--clay);
}
h1 {
	margin: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: clamp(36px, 5.4vw, 60px);
	line-height: 1.04;
	letter-spacing: -0.025em;
	border: 0;
}
h1 em {
	font-style: italic;
	color: var(--blue);
}
.lede {
	margin: 24px 0 0;
	max-width: 34em;
	font-size: 18px;
	line-height: 1.55;
}
.sub {
	margin: 12px 0 0;
	max-width: 34em;
	font-size: 15px;
	line-height: 1.55;
	color: var(--muted);
}
.install {
	position: relative;
	display: flex;
	align-items: stretch;
	margin-top: 32px;
	max-width: 620px;
	border: 1px solid var(--line);
	border-radius: 10px;
	background: var(--vp-c-bg-alt);
	overflow: hidden;
}
.install code {
	flex: 1;
	min-width: 0;
	padding: 14px 16px;
	font-size: 13.5px;
	white-space: nowrap;
	overflow-x: auto;
	background: none;
	color: var(--ink);
}
.prompt {
	margin-right: 10px;
	color: var(--clay);
	user-select: none;
}
.copy {
	flex: none;
	min-width: 76px;
	padding: 0 16px;
	border: 0;
	border-left: 1px solid var(--line);
	background: transparent;
	color: var(--muted);
	font: inherit;
	font-size: 13px;
	font-weight: 600;
	cursor: pointer;
	transition: color 0.15s, background 0.15s;
}
.copy:hover,
.copy:focus-visible {
	color: var(--clay);
	background: var(--vp-c-brand-soft);
}
.copy.done {
	color: var(--clay);
}
.platform {
	margin: 10px 0 0;
	font-size: 13px;
	color: var(--muted);
}
.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 12px;
	margin-top: 28px;
}
.btn {
	display: inline-block;
	padding: 10px 22px;
	border: 1px solid var(--line);
	border-radius: 999px;
	font-size: 15px;
	font-weight: 600;
	color: var(--ink);
	text-decoration: none;
	transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.btn:hover {
	border-color: var(--clay);
	color: var(--clay);
}
.btn.primary {
	background: var(--clay);
	border-color: var(--clay);
	color: #fff;
}
.btn.primary:hover {
	background: var(--vp-c-brand-2);
	border-color: var(--vp-c-brand-2);
	color: #fff;
}

/* loop diagram */
.loop {
	margin: 0;
}
.loop svg {
	display: block;
	width: 100%;
	max-width: 440px;
	margin: 0 auto;
	overflow: visible;
}
.loop figcaption {
	display: flex;
	justify-content: center;
	align-items: center;
	gap: 8px;
	margin-top: 8px;
	font-size: 13px;
	color: var(--muted);
}
.key {
	width: 10px;
	height: 10px;
	border-radius: 50%;
	margin-left: 12px;
}
.key:first-child {
	margin-left: 0;
}
.key.b {
	background: var(--clay);
}
.key.s {
	background: var(--blue);
}
.halo {
	fill: none;
	stroke: var(--line);
	stroke-width: 1;
	stroke-dasharray: 2 7;
	transform-origin: 200px 200px;
	animation: spin 90s linear infinite;
}
.arc {
	fill: none;
	stroke-width: 3.5;
	stroke-linecap: round;
	stroke-dasharray: 3 9;
	animation: flow 1.4s linear infinite;
}
.stroke-b {
	stroke: var(--clay);
}
.stroke-s {
	stroke: var(--blue);
}
.fill-b {
	fill: var(--clay);
}
.fill-s {
	fill: var(--blue);
}
.node {
	fill: var(--vp-c-bg);
	stroke-width: 2.5;
}
text {
	text-anchor: middle;
	fill: var(--ink);
}
.node-title {
	font-family: var(--serif);
	font-size: 17px;
	font-weight: 600;
}
.node-sub {
	font-size: 11px;
	letter-spacing: 0.04em;
}
.center-big {
	font-family: var(--serif);
	font-size: 30px;
	font-style: italic;
}
.center-sub {
	font-size: 12px;
	letter-spacing: 0.1em;
	text-transform: uppercase;
	fill: var(--muted);
}
.stem {
	stroke: var(--line);
	stroke-width: 2;
	stroke-dasharray: 3 3;
}
.pill {
	fill: var(--vp-c-bg-alt);
	stroke: var(--line);
}
.pill-text {
	font-size: 13px;
	font-weight: 600;
}
@keyframes flow {
	to {
		stroke-dashoffset: -12;
	}
}
@keyframes spin {
	to {
		transform: rotate(360deg);
	}
}
@media (prefers-reduced-motion: reduce) {
	.arc,
	.halo {
		animation: none;
	}
}

/* features */
.features {
	border-top: 1px solid var(--line);
}
.feature {
	display: grid;
	grid-template-columns: 180px minmax(0, 1fr);
	column-gap: 48px;
	padding: 36px 0;
	border-bottom: 1px solid var(--line);
}
.kicker {
	grid-row: span 3;
	margin: 6px 0 0;
	font-size: 13px;
	font-weight: 600;
	letter-spacing: 0.1em;
	text-transform: uppercase;
	color: var(--clay);
}
.feature:nth-child(even) .kicker {
	color: var(--blue);
}
.feature h2 {
	margin: 0;
	padding: 0;
	border: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: 26px;
	line-height: 1.2;
	letter-spacing: -0.015em;
}
.feature p:not(.kicker) {
	margin: 10px 0 0;
	max-width: 40em;
	line-height: 1.6;
	color: var(--muted);
}
.feature a {
	margin-top: 12px;
	font-size: 14px;
	font-weight: 600;
	color: var(--clay);
	text-decoration: none;
}
.feature a:hover {
	text-decoration: underline;
}

/* quick start */
.quick {
	padding: 64px 0 0;
}
.quick h2,
.cta h2 {
	margin: 0;
	padding: 0;
	border: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: 30px;
	letter-spacing: -0.015em;
}
.quick pre {
	margin: 24px 0 0;
	padding: 22px 24px;
	border-radius: 12px;
	background: var(--vp-c-bg-alt);
	border: 1px solid var(--line);
	overflow-x: auto;
	font-size: 14px;
	line-height: 1.9;
}
.quick pre code {
	background: none;
	padding: 0;
	color: var(--ink);
}
.c {
	color: var(--muted);
	opacity: 0.75;
}
.p {
	color: var(--clay);
	margin-right: 8px;
	user-select: none;
}
.note {
	margin: 14px 0 0;
	font-size: 14px;
	color: var(--muted);
}

/* closing */
.cta {
	margin-top: 72px;
	padding: 48px 0 0;
	border-top: 1px solid var(--line);
	text-align: center;
}
.cta .actions {
	justify-content: center;
}

@media (max-width: 860px) {
	.hero {
		grid-template-columns: minmax(0, 1fr);
		padding-top: 40px;
		gap: 32px;
	}
	.loop {
		order: 2;
	}
	.feature {
		grid-template-columns: minmax(0, 1fr);
	}
	.kicker {
		grid-row: auto;
		margin: 0 0 10px;
	}
}
@media (max-width: 480px) {
	.ob {
		padding: 0 16px 64px;
	}
	.lede {
		font-size: 16px;
	}
	.install code {
		font-size: 12px;
	}
}
</style>
