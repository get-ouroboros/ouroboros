import { expect, test } from "bun:test";
import { serverAuthenticates, wsUrl } from "../src/auth.ts";

const docWith = (content?: string) => ({ querySelector: (sel: string) => (sel === 'meta[name="ouroboros-auth"]' && content !== undefined ? { getAttribute: () => content } : null) }) as unknown as Document;

test("the marker is the meta tag with content server", () => {
	expect(serverAuthenticates(docWith("server"))).toBe(true);
	expect(serverAuthenticates(docWith("other"))).toBe(false);
	expect(serverAuthenticates(docWith())).toBe(false);
});

test("the ws URL omits the token when there is none", () => {
	expect(wsUrl("ws", "h:1", null)).toBe("ws://h:1/ws");
	expect(wsUrl("wss", "h:1", "a b", "s1")).toBe("wss://h:1/ws?token=a+b&session=s1");
	expect(wsUrl("ws", "h:1", null, "s1")).toBe("ws://h:1/ws?session=s1");
});
