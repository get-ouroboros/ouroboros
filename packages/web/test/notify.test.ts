import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { SessionSummary } from "@get-ouroboros/ouroboros-protocol";

// show() reads document, window, location and Notification on every call. Other test files replace these globals
// with their own stubs (markdown.test.ts swaps in a document without querySelector), so install complete ones
// before each test, whatever ran before, and put the originals back afterwards.
const g = globalThis as Record<string, unknown>;
const keys = ["document", "window", "location", "Notification"] as const;
const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(g, k)]));
const shown: { title: string; body?: string }[] = [];
class FakeNotification {
	static permission = "granted";
	onclick: unknown;
	constructor(title: string, o?: { body?: string }) {
		shown.push({ title, body: o?.body });
	}
}
function installGlobals() {
	g.document = { title: "Ouroboros", querySelector: () => null, hasFocus: () => false, visibilityState: "hidden" };
	g.location = { search: "", href: "http://localhost/", host: "localhost", protocol: "http:" };
	g.Notification = FakeNotification;
	g.window = { Notification: FakeNotification, focus: () => {} };
}
installGlobals(); // notify pulls in browser-only modules that read these at load.
const { notifyEvent, notifySessions, setNotificationText, setWaitingText } = await import("../src/notify.ts");
const { configureConnection } = await import("@get-ouroboros/ouroboros-client");

afterAll(() => {
	for (const [k, d] of saved) {
		if (d) Object.defineProperty(g, k, d);
		else delete g[k];
	}
});

const sum = (id: string, waiting?: SessionSummary["waiting"]): SessionSummary => ({ id, title: "Fractions", waiting }) as SessionSummary;

beforeEach(() => {
	installGlobals();
	configureConnection({ host: "localhost", secure: false }); // No session on show, whatever an earlier file left.
	shown.length = 0;
	setNotificationText();
	setWaitingText();
});

test("setNotificationText words the shown session's notifications; undefined restores the default", () => {
	setNotificationText((e) => (e.type === "turn-end" ? { title: "Tutor replied", detail: "Your answer please", kind: "done" } : undefined));
	notifyEvent({ type: "turn-end", role: "builder", stopReason: "end_turn" });
	expect(shown.map((s) => s.title)).toEqual(["Tutor replied"]);
	notifyEvent({ type: "question", id: "q", role: "builder", questions: [] });
	expect(shown).toHaveLength(1);
	setNotificationText();
	notifyEvent({ type: "turn-end", role: "builder", stopReason: "end_turn" });
	expect(shown[1]!.title).toBe("Builder finished");
});

test("a throwing notification text shows nothing and does not throw", () => {
	const err = mock(() => {});
	const orig = console.error;
	console.error = err;
	try {
		setNotificationText(() => {
			throw new Error("host bug");
		});
		expect(() => notifyEvent({ type: "turn-end", role: "builder", stopReason: "end_turn" })).not.toThrow();
	} finally {
		console.error = orig;
	}
	expect(shown).toHaveLength(0);
	expect(err).toHaveBeenCalled();
});

test("setWaitingText words sessions not on show, once per distinct text", () => {
	setWaitingText((w, s) => ({ title: "Your tutor is waiting", detail: `${s.title}: ${w.kind}` }));
	notifySessions([sum("a"), sum("b")]); // seeds
	notifySessions([sum("a"), sum("b", { kind: "question" })]);
	notifySessions([sum("a"), sum("b", { kind: "question" })]);
	expect(shown).toHaveLength(1);
	expect(shown[0]).toMatchObject({ title: "Your tutor is waiting" });
	expect(shown[0]!.body).toContain("Fractions: question");
});

test("setWaitingText re-notifies when the title or detail changes", () => {
	setWaitingText((w, x) => ({ title: `${x.title} waits`, detail: w.kind === "permission" ? w.detail : "Question" }));
	const b = (title: string, detail: string) => ({ ...sum("b", { kind: "permission", detail }), title });
	notifySessions([sum("a"), sum("b")]); // seeds
	notifySessions([sum("a"), b("Fractions", "Permission: Bash")]);
	notifySessions([sum("a"), b("Fractions", "Permission: Edit")]);
	notifySessions([sum("a"), b("Decimals", "Permission: Edit")]);
	notifySessions([sum("a"), b("Decimals", "Permission: Edit")]);
	expect(shown.map((n) => n.title)).toEqual(["Fractions waits", "Fractions waits", "Decimals waits"]);
	expect(shown[1]!.body).toContain("Permission: Edit");
});

test("a waiting text returning undefined shows nothing", () => {
	setWaitingText(() => undefined);
	notifySessions([sum("a"), sum("b")]);
	notifySessions([sum("a"), sum("b", { kind: "question" })]);
	expect(shown).toHaveLength(0);
});

test("setWaitingText() restores the default wording", () => {
	setWaitingText(() => ({ title: "Custom", detail: "x" }));
	setWaitingText();
	notifySessions([sum("a"), sum("b")]);
	notifySessions([sum("a"), sum("b", { kind: "question" })]);
	expect(shown).toHaveLength(1);
	expect(shown[0]!.title).toBe("Needs you");
	expect(shown[0]!.body).toContain("Has a question for you");
});

test("a throwing waiting text is logged and shows nothing; it is not asked about a session that stopped waiting", () => {
	const err = mock(() => {});
	const orig = console.error;
	console.error = err;
	const asked = mock(() => {
		throw new Error("host bug");
	});
	try {
		notifySessions([sum("a"), sum("b", { kind: "question" })]); // seeds
		setWaitingText(asked);
		notifySessions([sum("a"), sum("b")]); // b stopped waiting: nothing to word
		expect(asked).not.toHaveBeenCalled();
		notifySessions([sum("a"), sum("b", { kind: "question" })]);
	} finally {
		console.error = orig;
	}
	expect(asked).toHaveBeenCalled();
	expect(err).toHaveBeenCalled();
	expect(shown).toHaveLength(0);
});

test("inLoop is the loop state for every event, not just turn ends", async () => {
	const { store } = await import("@get-ouroboros/ouroboros-client");
	const seen: [string, boolean][] = [];
	setNotificationText((e, inLoop) => {
		seen.push([e.type, inLoop]);
		return undefined;
	});
	const before = store.state;
	store.state = { ...before, loop: true } as typeof store.state;
	try {
		notifyEvent({ type: "question", id: "q1", role: "builder", questions: [] });
		notifyEvent({ type: "turn-end", role: "builder", stopReason: "end_turn" });
	} finally {
		store.state = before;
	}
	notifyEvent({ type: "question", id: "q2", role: "builder", questions: [] });
	expect(seen).toEqual([
		["question", true],
		["turn-end", true],
		["question", false],
	]);
});
