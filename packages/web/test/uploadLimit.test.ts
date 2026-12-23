import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
const styles = () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) });
for (const name of ["composer", "lightbox", "settings", "update", "confirm", "transcript", "sidebar", "controls"]) mock.module(`../src/${name}.module.css`, styles);
const { initAttachments } = await import("../src/attachments.ts");

afterAll(() => GlobalRegistrator.unregister());

const MB = 1024 * 1024;

let input: HTMLTextAreaElement;
let attachments: ReturnType<typeof initAttachments>;

beforeEach(() => {
	document.body.innerHTML = '<div id="flash"></div><div id="zone"><form><textarea></textarea><div><span></span></div></form></div>';
	const form = document.querySelector("form")!;
	input = form.querySelector("textarea")!;
	const bar = form.querySelector("div")!;
	attachments = initAttachments(form, input, bar, bar.firstElementChild, document.getElementById("zone")!);
});

/** A file that reports `size` without holding it. */
function fake(size: number, name = "a.zip", type = "application/zip") {
	const file = new File(["x"], name, { type });
	Object.defineProperty(file, "size", { value: size });
	return file;
}
function paste(...files: File[]) {
	const ev = new Event("paste", { cancelable: true });
	Object.defineProperty(ev, "clipboardData", { value: { files } });
	input.dispatchEvent(ev);
}

describe("reading", () => {
	test("a truncated read is rejected instead of attaching an empty file", async () => {
		paste(fake(2 * MB, "huge.bin"));
		await expect(attachments.take()).rejects.toThrow("Could not read all of huge.bin; it may be too large for this browser.");
	});

	test("an empty file attaches as an empty string, and others whole", async () => {
		paste(new File([], "empty.txt", { type: "text/plain" }), new File([], "untyped"), new File(["hello"], "hello.txt", { type: "text/plain" }));
		const { files } = await attachments.take();
		expect(files!.map((f) => f.data)).toEqual(["", "", btoa("hello")]);
	});
});
