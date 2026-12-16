import { afterAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
mock.module("../src/sidebar.module.css", () => ({ default: new Proxy({}, { get: (_t, k) => String(k) }) }));
const { createHostLinks } = await import("../src/hostLinks.ts");

/** A fresh links row with these links set. */
function rendered(links: Parameters<ReturnType<typeof createHostLinks>["set"]>[0]) {
	const h = createHostLinks();
	h.set(links);
	return h.el;
}

afterAll(() => GlobalRegistrator.unregister());

describe("host links", () => {
	test("a GET link is a same-tab anchor", () => {
		const row = rendered([{ label: "Admin", href: "/admin" }]);
		const a = row.querySelector("a")!;
		expect(a.getAttribute("href")).toBe("/admin");
		expect(a.textContent).toBe("Admin");
		expect(a.hasAttribute("target")).toBe(false);
		expect(row.hidden).toBe(false);
	});

	test("a POST link is a form with a submit button", () => {
		const row = rendered([{ label: "Sign out", href: "/logout", method: "post" }]);
		const form = row.querySelector("form")!;
		expect(form.getAttribute("method")).toBe("post");
		expect(form.getAttribute("action")).toBe("/logout");
		const button = form.querySelector("button")!;
		expect(button.type).toBe("submit");
		expect(button.textContent).toBe("Sign out");
		expect(row.querySelector("a")).toBeNull();
	});

	test("hrefs that are not a single-slash path are skipped, labels are text", () => {
		const row = rendered([
			{ label: "a", href: "https://evil.example/" },
			{ label: "b", href: "//evil.example/" },
			{ label: "c", href: "javascript:alert(1)" },
			{ label: "d", href: "admin" },
			{ label: "e", href: "/\n/evil.example" },
			{ label: "f", href: "/\t/evil.example" },
			{ label: "g", href: "/\\evil.example" },
			{ label: "   ", href: "/blank" },
			{ label: "<b>ok</b>", href: "/ok" },
		]);
		expect(row.querySelectorAll("a").length).toBe(1);
		expect(row.querySelector("a")!.textContent).toBe("<b>ok</b>");
		expect(row.querySelector("b")).toBeNull();
	});

	test("a second call replaces the first; none hides the row", () => {
		const h = createHostLinks();
		const row = h.el;
		h.set([{ label: "One", href: "/1" }, { label: "Two", href: "/2" }]);
		h.set([{ label: "Three", href: "/3" }]);
		expect(row.querySelectorAll("a").length).toBe(1);
		expect(row.textContent).toBe("Three");
		h.set([]);
		expect(row.hidden).toBe(true);
		expect(row.querySelectorAll("a").length).toBe(0);
		expect(createHostLinks().el.hidden).toBe(true);
	});

	test("the top row filters the same way, is a labelled menu and is hidden while empty", () => {
		const h = createHostLinks("top");
		expect(h.el.hidden).toBe(true);
		expect(h.el.className).toBe("hostLinksTop");
		expect(h.el.getAttribute("aria-label")).toBe("Menu links");
		h.set([{ label: "Courses", href: "/courses" }, { label: "Out", href: "/out", method: "post" }, { label: "x", href: "https://evil.example/" }, { label: " ", href: "/b" }]);
		expect(h.el.hidden).toBe(false);
		expect(h.el.querySelector("a")!.getAttribute("href")).toBe("/courses");
		expect(h.el.querySelector("form")!.getAttribute("action")).toBe("/out");
		expect(h.el.querySelectorAll("li").length).toBe(2);
		h.set([]);
		expect(h.el.hidden).toBe(true);
		expect(createHostLinks().el.className).toBe("hostLinks");
	});

	test("appearance \"button\" marks the item, for a link and a form; anything else leaves it plain", () => {
		const row = rendered([
			{ label: "Courses", href: "/courses", appearance: "button" },
			{ label: "Out", href: "/out", method: "post", appearance: "button" },
			{ label: "Admin", href: "/admin" },
		]);
		const items = [...row.querySelectorAll("li")];
		expect(items.map((li) => li.classList.contains("hostLinkAsButton"))).toEqual([true, true, false]);
		expect(items[0]!.querySelector("a")!.getAttribute("href")).toBe("/courses");
		expect(items[1]!.querySelector("form button")!.textContent).toBe("Out");
	});
});
