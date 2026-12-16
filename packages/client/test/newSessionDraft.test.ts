import { describe, expect, test } from "bun:test";
import { armDraft, dropPendingDraft, dropRejectedDraft, takeCreatedDraft } from "../src/newSessionDraft.ts";

describe("a new session's pending draft", () => {
	test("goes to the session created, once", () => {
		expect(armDraft("edit me")).toBeString();
		expect(takeCreatedDraft()).toBe("edit me");
		expect(takeCreatedDraft()).toBeUndefined();
	});

	test("is dropped when its request is rejected, not when another one is", () => {
		const rid = armDraft("x");
		dropRejectedDraft("someone-else");
		// A rejection of a message sent without a request id.
		dropRejectedDraft(undefined);
		expect(takeCreatedDraft()).toBe("x");
		armDraft("y");
		const rid2 = armDraft("z");
		expect(rid2).not.toBe(rid);
		dropRejectedDraft(rid2);
		expect(takeCreatedDraft()).toBeUndefined();
	});

	test("is dropped when the socket closes", () => {
		armDraft("x");
		dropPendingDraft();
		expect(takeCreatedDraft()).toBeUndefined();
	});

	test("is replaced by a later new session without one", () => {
		armDraft("x");
		expect(armDraft(undefined)).toBeUndefined();
		expect(takeCreatedDraft()).toBeUndefined();
	});

	test("runs onCreated once the session is made, not when its request is rejected", () => {
		let created = 0;
		const rid = armDraft(undefined, () => created++);
		expect(rid).toBeString();
		dropRejectedDraft(rid);
		expect(takeCreatedDraft()).toBeUndefined();
		expect(created).toBe(0);
		armDraft("d", () => created++);
		expect(takeCreatedDraft()).toBe("d");
		expect(takeCreatedDraft()).toBeUndefined();
		expect(created).toBe(1);
	});
});
