import { describe, expect, test } from "bun:test";
import { versionText } from "../src/versionLabel.ts";

describe("sidebar version label", () => {
	test("Ouroboros shows its package version until the server sends one", () => {
		expect(versionText("Ouroboros", "7.5.0")).toBe("Ouroboros v7.5.0");
		expect(versionText("Ouroboros", "7.5.0", "7.5.0 37e8d64")).toBe("Ouroboros v7.5.0 37e8d64");
		expect(versionText("Ouroboros", "7.5.0", "37e8d64 (dev)")).toBe("Ouroboros 37e8d64 (dev)");
	});

	test("a host shows its own name, with its version once the server sends it", () => {
		expect(versionText("metalearn", "7.5.0")).toBe("metalearn");
		expect(versionText("metalearn", "7.5.0", "0.1.0")).toBe("metalearn v0.1.0");
	});
});
