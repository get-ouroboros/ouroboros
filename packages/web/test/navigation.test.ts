import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost:3000/?token=t&session=s1" });

const client = await import("@get-ouroboros/ouroboros-client");
const { bindNavigation, urlSession, urlToken } = await import("../src/navigation.ts");

/** A socket that never opens, so switchSession reconnects without a server. */
const fakeSocket = () => ({ readyState: 0, close() {}, send() {} }) as unknown as WebSocket;
const at = (search: string) => history.replaceState(null, "", `/${search}`);

client.configureConnection({ host: "localhost:3000", secure: false, token: "t", sessionId: "s1", createSocket: fakeSocket });
client.connect({ message() {}, open() {}, close() {} });
const unbind = bindNavigation();
// Unbind before happy-dom goes, so a later test file's switchSession doesn't reach a listener that needs `history`.
afterAll(() => {
	unbind();
	// Leave no session on show for later test files, whichever test ran last.
	client.configureConnection({ host: "localhost:3000", secure: false, createSocket: fakeSocket });
	GlobalRegistrator.unregister();
});

beforeEach(() => at("?token=t&session=s1"));

describe("urlToken and urlSession", () => {
	test("read ?token= and ?session=", () => {
		expect(urlToken()).toBe("t");
		expect(urlSession()).toBe("s1");
	});

	test("are null and undefined when absent", () => {
		at("");
		expect(urlToken()).toBeNull();
		expect(urlSession()).toBeUndefined();
	});
});

describe("bindNavigation", () => {
	test("a switch records the session in the URL, keeping the token", () => {
		client.switchSession("s2");
		expect(location.search).toBe("?token=t&session=s2");
	});

	test("a switch to the server's default session drops ?session=", () => {
		client.switchSession(undefined);
		expect(location.search).toBe("?token=t");
	});

	test("a switch keeps the history entry's state", () => {
		history.replaceState({ settings: true }, "", "/?token=t&session=s1");
		client.switchSession("s3");
		expect(history.state).toEqual({ settings: true });
	});

	test("Back/Forward to another session switches the connection to it", () => {
		client.switchSession("s4");
		at("?token=t&session=s5");
		dispatchEvent(new PopStateEvent("popstate"));
		expect(client.sessionId).toBe("s5");
		expect(location.search).toBe("?token=t&session=s5");
	});

	test("Back/Forward to an entry without ?session= switches to the default session", () => {
		client.switchSession("s6");
		at("?token=t");
		dispatchEvent(new PopStateEvent("popstate"));
		expect(client.sessionId).toBeUndefined();
		expect(location.search).toBe("?token=t");
	});
});
