import { expect, test } from "bun:test";
import { relativePath } from "@get-ouroboros/ouroboros-protocol/types";

test("relativePath: a path inside dir is shown relative to it", () => {
	expect(relativePath("/ws/src/a.ts", "/ws")).toBe("src/a.ts");
	expect(relativePath("/ws/src/a.ts", "/ws/")).toBe("src/a.ts");
	expect(relativePath("/ws//src/a.ts", "/ws")).toBe("src/a.ts");
	expect(relativePath("C:\\ws\\a.ts", "C:\\ws")).toBe("a.ts");
	expect(relativePath("C:/ws/src/a.ts", "C:\\ws")).toBe("src/a.ts");
	expect(relativePath("C:\\ws\\src\\a.ts", "C:/ws")).toBe("src\\a.ts");
});

test("relativePath: anything else is left as given", () => {
	expect(relativePath("/wsx/a.ts", "/ws")).toBe("/wsx/a.ts");
	expect(relativePath("/other/a.ts", "/ws")).toBe("/other/a.ts");
	expect(relativePath("/ws", "/ws")).toBe("/ws");
	expect(relativePath("/ws/", "/ws")).toBe("/ws/");
	expect(relativePath("/ws//", "/ws")).toBe("/ws//");
	expect(relativePath("/ws/a.ts", undefined)).toBe("/ws/a.ts");
	expect(relativePath("/a.ts", "/")).toBe("/a.ts");
});
