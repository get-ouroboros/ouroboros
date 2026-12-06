// `ouroboros rc`: find the Tailscale CLI, check the tailnet can serve HTTPS, and run a foreground `tailscale serve`
// that proxies https://<machine>.<tailnet>.ts.net:<port> to the loopback server. The proxy lives only as long as
// the child process, so it never touches the user's saved serve config.

import { existsSync } from "node:fs";

export interface TailscaleDeps {
	which(name: string): string | null;
	exists(path: string): boolean;
	run(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
	/** Long-running child; onOutput gets stdout and stderr text as it arrives. */
	spawn(cmd: string[], onOutput: (text: string) => void): { exited: Promise<number>; kill(): void };
}

/** A running foreground `tailscale serve`. */
export interface TailnetProxy {
	stop(): void;
	exited: Promise<number>;
}

/** A tailnet that can serve HTTPS: its MagicDNS name and a way to proxy a local port to it. */
export interface Tailnet {
	hostname: string;
	serve(port: number): Promise<TailnetProxy>;
}

export class TailscaleError extends Error {}

const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

async function pump(stream: ReadableStream<Uint8Array>, onText: (text: string) => void) {
	const decoder = new TextDecoder();
	for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
}

const defaultDeps: TailscaleDeps = {
	which: Bun.which,
	exists: existsSync,
	async run(cmd) {
		const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, stdout, stderr };
	},
	spawn(cmd, onOutput) {
		// stdin must be a pipe, not /dev/null: the macOS app's CLI fails ("The Tailscale GUI failed to start") without one.
		const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		void pump(proc.stdout, onOutput).catch(() => {});
		void pump(proc.stderr, onOutput).catch(() => {});
		return { exited: proc.exited, kill: () => proc.kill() };
	},
};

/** The tailscale CLI: on PATH, else the one inside the macOS app. */
export function findTailscale(deps: TailscaleDeps = defaultDeps): string {
	const onPath = deps.which("tailscale");
	if (onPath) return onPath;
	if (deps.exists(APP_CLI)) return APP_CLI;
	throw new TailscaleError("the tailscale CLI was not found; install Tailscale or put `tailscale` on PATH");
}

/** This machine's MagicDNS name, e.g. mac.tail1234.ts.net, after checking it can get an HTTPS certificate. */
export async function tailscaleHostname(bin: string, deps: TailscaleDeps = defaultDeps): Promise<string> {
	const { code, stdout, stderr } = await deps.run([bin, "status", "--json"]);
	if (code !== 0) throw new TailscaleError(`\`tailscale status\` failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
	let status: { BackendState?: string; Self?: { DNSName?: string }; CertDomains?: string[] | null };
	try {
		status = JSON.parse(stdout);
	} catch {
		throw new TailscaleError(`\`tailscale status --json\` printed something other than JSON${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
	}
	if (status.BackendState !== "Running") throw new TailscaleError(`Tailscale is not connected (state: ${status.BackendState ?? "unknown"}); open Tailscale and sign in`);
	const name = (status.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
	if (!name) throw new TailscaleError("MagicDNS is not enabled for this tailnet");
	if (!(status.CertDomains ?? []).some((d) => d.toLowerCase() === name)) {
		throw new TailscaleError("HTTPS certificates are not enabled for this tailnet; enable them at https://login.tailscale.com/admin/dns and run again");
	}
	return name;
}

/** Runs `tailscale serve` in the foreground; resolves once it prints the URL it serves. */
export function startServe(bin: string, port: number, hostname: string, deps: TailscaleDeps = defaultDeps, timeoutMs = 15_000): Promise<TailnetProxy> {
	let output = "";
	let stopped = false;
	const detail = () => {
		const o = output.trim();
		return o ? `: ${o}` : "";
	};
	return new Promise((resolve, reject) => {
		const child = deps.spawn([bin, "serve", `--https=${port}`, `http://127.0.0.1:${port}`], (text) => {
			output += text;
			ready();
		});
		function ready() {
			if (!output.includes(`https://${hostname}`)) return;
			clearTimeout(timer);
			resolve({ stop, exited: child.exited });
		}
		const stop = () => {
			if (stopped) return;
			stopped = true;
			child.kill();
		};
		const timer = setTimeout(() => {
			stop();
			reject(new TailscaleError(`\`tailscale serve\` did not start within ${Math.round(timeoutMs / 1000)} s${detail()}`));
		}, timeoutMs);
		void child.exited.then((code) => {
			clearTimeout(timer);
			reject(new TailscaleError(`\`tailscale serve\` exited (code ${code})${detail()}`));
		});
	});
}

/** The tailnet this machine can serve HTTPS on: its MagicDNS name and how to start `tailscale serve` for a port. */
export async function findTailnet(deps: TailscaleDeps = defaultDeps): Promise<Tailnet> {
	const bin = findTailscale(deps);
	const hostname = await tailscaleHostname(bin, deps);
	return { hostname, serve: (port) => startServe(bin, port, hostname, deps) };
}
