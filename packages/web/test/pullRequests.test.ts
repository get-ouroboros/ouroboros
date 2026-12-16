import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
mock.module("../src/pullRequests.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
const { prBadge, prLabel, prState, prTooltip, prsTooltip, renderPullRequests } = await import("../src/pullRequests.ts");

afterAll(() => GlobalRegistrator.unregister());

const pr = (n: number, extra = {}) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, repo: "o/r", at: n, ...extra });

describe("helpers", () => {
	test("label, state and tooltip", () => {
		expect(prLabel(pr(7))).toBe("#7");
		expect(prState(pr(7))).toBe("unknown");
		expect(prState(pr(7, { state: "merged" }))).toBe("merged");
		expect(prTooltip(pr(7))).toBe("o/r#7");
		expect(prTooltip(pr(7, { title: "Fix", state: "open", review: "changes_requested" }))).toBe("o/r#7: Fix (Open, Changes requested)");
		expect(prTooltip(pr(7, { title: "Fix", review: "approved" }))).toBe("o/r#7: Fix (Approved)");
	});
	test("a session's tooltip lists the newest first", () => {
		expect(prsTooltip([pr(1), pr(2)])).toBe("o/r#2\no/r#1");
	});
	test("the sidebar badge takes the newest state", () => {
		const b = prBadge([pr(1, { state: "closed" }), pr(2, { state: "draft" })]);
		expect(b.dataset.state).toBe("draft");
		expect(b.title).toContain("o/r#1");
	});
});

const chip = () => document.querySelector("#top h1 + span") as HTMLElement;

describe("renderPullRequests", () => {
	document.body.innerHTML = `<header id="top"><h1>x</h1></header>`;
	test("shows the newest PR with a +N menu, and hides when there are none", () => {
		renderPullRequests([pr(1), pr(2, { state: "open" })]);
		const link = chip().querySelector("a") as HTMLAnchorElement;
		expect(chip().hidden).toBe(false);
		expect(link.textContent).toBe("#2");
		expect(link.target).toBe("_blank");
		expect(link.rel).toBe("noopener noreferrer");
		expect(link.dataset.state).toBe("open");
		const more = chip().querySelector("button") as HTMLButtonElement;
		expect(more.textContent).toBe("+1");
		const menu = chip().querySelector(".menu") as HTMLElement;
		expect(menu.hidden).toBe(true);
		more.click();
		expect(menu.hidden).toBe(false);
		expect(menu.querySelectorAll("a").length).toBe(2);
		// A state update with the same PRs (only checkedAt moved) keeps the open menu.
		renderPullRequests([pr(1), pr(2, { state: "open", checkedAt: 5 })]);
		expect(chip().querySelector(".menu")).toBe(menu);
		expect(menu.hidden).toBe(false);
		renderPullRequests([pr(3)]);
		expect(chip().querySelector("button")).toBeNull();
		renderPullRequests(undefined);
		expect(chip().hidden).toBe(true);
		expect(chip().children.length).toBe(0);
	});
});
