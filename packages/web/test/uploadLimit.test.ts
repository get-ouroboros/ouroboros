import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MAX_ATTACHMENTS_BYTES, type SettingsMessage } from "@get-ouroboros/ouroboros-protocol";

GlobalRegistrator.register({ url: "http://localhost/" });
const styles = () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) });
for (const name of ["composer", "lightbox", "settings", "update", "confirm", "transcript", "sidebar", "controls"]) mock.module(`../src/${name}.module.css`, styles);
const { initAttachments, setHostUploadLimit, setMaxUploadMB } = await import("../src/attachments.ts");
const { initSettings, renderSettings, setUploadLimitOverridden } = await import("../src/settings.ts");

afterAll(() => GlobalRegistrator.unregister());
afterEach(() => {
	setHostUploadLimit(undefined);
	setMaxUploadMB(10);
});

const MB = 1024 * 1024;
const title = (files: string) => `Attach files: images up to 5 MB, ${files}. You can also paste them or drop them anywhere on the chat.`;
const ceiling = title("other files with no size limit of their own, up to 380 MB per message in total");

let input: HTMLTextAreaElement;
let attachments: ReturnType<typeof initAttachments>;
let button: HTMLButtonElement;

beforeEach(() => {
	document.body.innerHTML = '<div id="flash"></div><div id="zone"><form><div class="field"><textarea></textarea></div><div id="bar"><span></span></div></form></div>';
	const form = document.querySelector("form")!;
	input = form.querySelector("textarea")!;
	const bar = form.querySelector<HTMLElement>("#bar")!;
	attachments = initAttachments(form, input, bar, bar.firstElementChild, document.getElementById("zone")!);
	button = bar.querySelector("button")!;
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
const flashed = () => document.getElementById("flash")!.textContent;
const names = () => attachments.list().map((c) => c.name);

describe("upload limit", () => {
	test("without an override the setting applies, with no total per message", () => {
		expect(button.title).toBe(title("other files up to 10 MB each"));
		paste(fake(10 * MB, "ok"), fake(10 * MB + 1, "big"));
		expect(names()).toEqual(["ok"]);
		expect(flashed()).toBe("big is 10.0 MB; files can be up to 10 MB.");
		setMaxUploadMB(100);
		expect(button.title).toBe(title("other files up to 100 MB each"));
		for (let i = 0; i < 4; i++) paste(fake(100 * MB, `f${i}`));
		expect(attachments.count()).toBe(5);
	});

	test("a lower override wins over the setting, whichever comes first", () => {
		setMaxUploadMB(50);
		setHostUploadLimit(2 * MB);
		expect(button.title).toBe(title("other files up to 2 MB each"));
		setMaxUploadMB(60);
		expect(button.title).toBe(title("other files up to 2 MB each"));
		paste(fake(3 * MB, "big"));
		expect(names()).toEqual([]);
		expect(flashed()).toBe("big is 3.0 MB; files can be up to 2 MB.");
	});

	test("a higher override applies until it is cleared", () => {
		setHostUploadLimit(200 * MB);
		setMaxUploadMB(20);
		expect(button.title).toBe(title("other files up to 200 MB each"));
		paste(fake(150 * MB, "big"));
		expect(names()).toEqual(["big"]);
		setHostUploadLimit(undefined);
		expect(button.title).toBe(title("other files up to 20 MB each"));
		paste(fake(21 * MB, "over"));
		expect(names()).toEqual(["big"]);
	});

	test("unlimited is limited only by the total per message", () => {
		setHostUploadLimit("unlimited");
		expect(button.title).toBe(ceiling);
		paste(fake(MAX_ATTACHMENTS_BYTES + 1, "huge"));
		expect(flashed()).toBe("huge doesn't fit: a message can carry up to 380 MB of attachments in total.");
		paste(fake(MB, "image.png", "image/png"), fake(MAX_ATTACHMENTS_BYTES - MB, "rest"));
		expect(names()).toEqual(["image.png", "rest"]);
		paste(fake(1, "one-more"), fake(1, "pic.png", "image/png"));
		expect(names()).toEqual(["image.png", "rest"]);
		expect(flashed()).toContain("pic.png doesn't fit");
	});

	test("a finite override past the ceiling promises and takes no more than it", () => {
		setHostUploadLimit(1000 * MB);
		expect(button.title).toBe(ceiling);
		paste(fake(500 * MB, "big"));
		expect(flashed()).toBe("big is 500.0 MB; files can be up to 380 MB.");
		expect(names()).toEqual([]);
	});

	test("images keep their 5 MB limit", () => {
		setHostUploadLimit("unlimited");
		paste(fake(6 * MB, "photo.png", "image/png"));
		expect(names()).toEqual([]);
		expect(flashed()).toBe("photo.png is 6.0 MB; images can be up to 5 MB.");
	});
});

test("thumbnails sit above the field, so the command highlight stays in line with the text", () => {
	paste(fake(MB, "image.png", "image/png"));
	const thumbs = document.querySelector(".thumbs")!;
	expect(thumbs.nextElementSibling).toBe(document.querySelector(".field"));
});

describe("reading", () => {
	test("a truncated read is rejected instead of attaching an empty file", async () => {
		setHostUploadLimit("unlimited");
		paste(fake(200 * MB, "huge.bin"));
		await expect(attachments.take()).rejects.toThrow("Could not read all of huge.bin; it may be too large for this browser.");
	});

	test("an empty file attaches as an empty string, and others whole", async () => {
		paste(new File([], "empty.txt", { type: "text/plain" }), new File([], "untyped"), new File(["hello"], "hello.txt", { type: "text/plain" }));
		const { files } = await attachments.take();
		expect(files!.map((f) => f.data)).toEqual(["", "", btoa("hello")]);
	});
});

describe("settings page", () => {
	const settings = { type: "settings", settings: { maxUploadMB: 10 } } as unknown as SettingsMessage;
	test("hides the Attachments section while the host sets the limit, in either order", () => {
		const nav = document.body.appendChild(document.createElement("nav"));
		nav.id = "sessions";
		initSettings({ onOpen() {}, onReturn: () => false });
		const section = document.querySelector<HTMLElement>('[aria-labelledby="settings-attachments"]')!;
		// Clearing before any settings (every connect does; hosted pages never get them) leaves it hidden.
		setUploadLimitOverridden(false);
		expect(section.hidden).toBe(true);
		// Override first: still hidden once the settings arrive.
		setUploadLimitOverridden(true);
		expect(section.hidden).toBe(true);
		renderSettings(settings);
		expect(section.hidden).toBe(true);
		// Cleared after settings: back.
		setUploadLimitOverridden(false);
		expect(section.hidden).toBe(false);
		// Settings first.
		setUploadLimitOverridden(true);
		expect(section.hidden).toBe(true);
		renderSettings(settings);
		expect(section.hidden).toBe(true);
		setUploadLimitOverridden(false);
		expect(section.hidden).toBe(false);
		nav.remove();
		document.getElementById("settings")!.remove();
	});
});
