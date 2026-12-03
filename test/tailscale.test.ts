import { expect, test } from "bun:test";
import { findTailscale, startServe, TailscaleError, tailscaleHostname, type TailscaleDeps } from "../src/tailscale.ts";

const APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function deps(o: Partial<TailscaleDeps> = {}): TailscaleDeps {
	return {
		which: () => null,
		exists: () => false,
		run: async () => ({ code: 0, stdout: "", stderr: "" }),
		spawn: () => ({ exited: new Promise(() => {}), kill() {} }),
		...o,
	};
}

test("findTailscale: PATH first, then the app bundle, else an error", () => {
	expect(findTailscale(deps({ which: () => "/usr/local/bin/tailscale", exists: () => true }))).toBe("/usr/local/bin/tailscale");
	expect(findTailscale(deps({ exists: (p) => p === APP }))).toBe(APP);
	expect(() => findTailscale(deps())).toThrow(TailscaleError);
});

const status = (o: object) => async () => ({ code: 0, stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "Mac.tail1.ts.net." }, CertDomains: ["mac.tail1.ts.net"], ...o }), stderr: "" });

test("tailscaleHostname: the MagicDNS name, or why HTTPS can't be served", async () => {
	let argv: string[] = [];
	const ok = status({});
	expect(await tailscaleHostname("ts", deps({ run: (cmd) => ((argv = cmd), ok()) }))).toBe("mac.tail1.ts.net");
	expect(argv).toEqual(["ts", "status", "--json"]);
	await expect(tailscaleHostname("ts", deps({ run: status({ BackendState: "Stopped" }) }))).rejects.toThrow(/not connected \(state: Stopped\)/);
	await expect(tailscaleHostname("ts", deps({ run: status({ Self: { DNSName: "" } }) }))).rejects.toThrow(/MagicDNS/);
	await expect(tailscaleHostname("ts", deps({ run: status({ CertDomains: null }) }))).rejects.toThrow(/HTTPS certificates/);
	await expect(tailscaleHostname("ts", deps({ run: async () => ({ code: 1, stdout: "", stderr: "daemon down" }) }))).rejects.toThrow(/daemon down/);
	await expect(tailscaleHostname("ts", deps({ run: async () => ({ code: 0, stdout: "nope", stderr: "" }) }))).rejects.toThrow(TailscaleError);
});

/** A fake child: emit() writes output, exit() ends it; kills are counted. */
function fakeChild() {
	let exit!: (code: number) => void;
	const exited = new Promise<number>((r) => (exit = r));
	const c = { argv: [] as string[], kills: 0, emit: (() => {}) as (text: string) => void, exit, exited };
	const d = deps({
		spawn: (cmd, onOutput) => {
			c.argv = cmd;
			c.emit = onOutput;
			return { exited, kill: () => c.kills++ };
		},
	});
	return { c, d };
}

test("startServe resolves once the URL is printed; stop() kills once", async () => {
	const { c, d } = fakeChild();
	const p = startServe("ts", 4317, "mac.tail1.ts.net", d);
	c.emit("Available within your tailnet:\n\n");
	c.emit("https://mac.tail1.ts.net:4317/\n");
	const proxy = await p;
	expect(c.argv).toEqual(["ts", "serve", "--https=4317", "http://127.0.0.1:4317"]);
	proxy.stop();
	proxy.stop();
	expect(c.kills).toBe(1);
});

test("startServe rejects with the output when the child exits first", async () => {
	const { c, d } = fakeChild();
	const p = startServe("ts", 4317, "mac.tail1.ts.net", d);
	c.emit("serve: HTTPS is not enabled\n");
	c.exit(1);
	await expect(p).rejects.toThrow(/HTTPS is not enabled/);
});

test("startServe kills the child and rejects on timeout", async () => {
	const { c, d } = fakeChild();
	await expect(startServe("ts", 4317, "mac.tail1.ts.net", d, 20)).rejects.toThrow(/did not start/);
	expect(c.kills).toBe(1);
});
