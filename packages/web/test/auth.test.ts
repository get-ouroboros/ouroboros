import { expect, test } from "bun:test";
import { serverAuthenticates } from "../src/auth.ts";

const docWith = (content?: string) => ({ querySelector: (sel: string) => (sel === 'meta[name="ouroboros-auth"]' && content !== undefined ? { getAttribute: () => content } : null) }) as unknown as Document;

test("the marker is the meta tag with content server", () => {
	expect(serverAuthenticates(docWith("server"))).toBe(true);
	expect(serverAuthenticates(docWith("other"))).toBe(false);
	expect(serverAuthenticates(docWith())).toBe(false);
});
