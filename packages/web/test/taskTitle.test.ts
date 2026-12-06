import { expect, test } from "bun:test";
import { createTaskTitle, taskLine } from "../src/taskTitle.ts";

test("a task message titles the page by its first line, capped", () => {
	expect(taskLine("  fix the bug \nin detail")).toBe("fix the bug");
	expect(taskLine("x".repeat(80))).toBe(`${"x".repeat(59)}…`);
});

test("a message without text or a /tag gives no title", () => {
	expect(taskLine("  \n ")).toBeUndefined();
	expect(taskLine("/tag")).toBeUndefined();
	expect(taskLine("/tag push v1")).toBeUndefined();
	expect(taskLine("/tagged release")).toBe("/tagged release");
});

test("the first message with a title line titles the transcript; later ones don't", () => {
	const t = createTaskTitle();
	t.add("/tag v1", "m1");
	t.add("", "m2");
	expect(t.current).toBeUndefined();
	t.add("build A", "m3");
	t.add("build B", "m4");
	expect(t.current).toBe("build A");
});

test("editing the titling message or one before it drops the title; a later one keeps it", () => {
	const t = createTaskTitle();
	t.add("/tag v1", "m1");
	t.add("build A", "m2");
	t.rewind("m3");
	expect(t.current).toBe("build A");
	t.rewind("m1");
	expect(t.current).toBeUndefined();
	t.add("build B", "m5");
	expect(t.current).toBe("build B");
	t.rewind("m5");
	expect(t.current).toBeUndefined();
});

test("a titling message that can't be edited goes with an earlier one that can", () => {
	const t = createTaskTitle();
	t.add("/tag v1", "m1");
	t.add("build A");
	t.rewind("m1");
	expect(t.current).toBeUndefined();
});

test("clear forgets the title and the messages", () => {
	const t = createTaskTitle();
	t.add("build A", "m1");
	t.clear();
	expect(t.current).toBeUndefined();
	t.rewind("m1");
	t.add("build B", "m2");
	expect(t.current).toBe("build B");
});
