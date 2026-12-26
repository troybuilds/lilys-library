// Source-level checks for the top-of-page layout: the Heart Jar sits in the
// left column directly under "Search your Library", with "Add a Book" in the
// right column. On narrow screens the same document order gives
// Search → Heart Jar → Add a Book.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseHtml, loadIndexHtml } from "./support/fakeDom.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const html = loadIndexHtml();
const doc = parseHtml(html);
const $ = (id) => doc.getElementById(id);

/** The body of the block whose opening brace follows `start`. */
function blockAt(text, start) {
    const open = text.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
    }
    throw new Error("unbalanced CSS");
}

/** Every top-level rule: { selector, body, media } (media = the enclosing @media query, or null). */
function rules(text) {
    const out = [];
    let i = 0;
    while (i < text.length) {
        const open = text.indexOf("{", i);
        if (open === -1) break;
        const selector = text.slice(i, open).trim();
        const body = blockAt(text, open - 1 < i ? i : open - 1);
        const end = open + body.length + 2;
        if (selector.startsWith("@media")) {
            for (const inner of rules(body)) out.push({ ...inner, media: selector });
        } else if (!selector.startsWith("@keyframes")) {
            out.push({ selector, body, media: null });
        }
        i = end;
    }
    return out;
}

const ALL = rules(css);
const ruleFor = (selector) => ALL.filter((r) => r.selector.split(",").map((s) => s.trim()).includes(selector));
const declared = (selector, property, media = null) => {
    const found = ruleFor(selector).filter((r) => r.media === media)
        .map((r) => r.body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`)))
        .filter(Boolean);
    return found.length ? found.at(-1)[1].trim() : undefined;
};
const describe = (n) => `${n.tagName.toLowerCase()}${n.getAttribute("id") ? "#" + n.getAttribute("id") : ""}${n.getAttribute("class") ? "." + n.getAttribute("class").split(/\s+/).join(".") : ""}`;
const elements = (node) => node.children.filter((n) => n.tagName);

// ---- Markup ------------------------------------------------------------------------

test("the Heart Jar markup appears exactly once", () => {
    assert.equal(html.split('id="heartJar"').length - 1, 1);
    assert.equal(html.split('class="heart-jar"').length - 1, 1);
    assert.equal(html.split("Lily's Heart Jar").length - 1, 1);
    for (const id of ["heartJar", "jarVisual", "jarHearts", "jarMore", "heartCount", "heartJarEmpty", "heartJarCaption", "heartAnnouncer"]) {
        assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} is unique`);
    }
});

test("top section: a left column (Search, then the Heart Jar) and Add a Book on the right", () => {
    const top = doc.body.query({ attr: ["class", "top-section"] });
    assert.equal(top.length, 1);
    assert.deepEqual(elements(top[0]).map(describe), ["div.search-column", "form#bookForm.add-section"]);
    const column = elements(top[0])[0];
    assert.deepEqual(elements(column).map(describe), ["form#searchForm.search-section", "section#heartJar.heart-jar"]);
});

test("document order is Search → Heart Jar → Add a Book (the mobile stacking order)", () => {
    const at = (id) => html.indexOf(`id="${id}"`);
    assert.ok(at("searchForm") < at("heartJar"), "Heart Jar after Search");
    assert.ok(at("heartJar") < at("bookForm"), "Add a Book after the Heart Jar");
    assert.ok(at("bookForm") < at("library"), "the library still follows the top section");
});

test("the Heart Jar is no longer a full-width block above the top section", () => {
    const main = $("main");
    assert.ok(!elements(main).some((n) => n.getAttribute("id") === "heartJar"), "not a direct child of <main>");
    assert.ok(html.indexOf('class="top-section"') < html.indexOf('id="heartJar"'));
});

test("the Heart Jar keeps its accessible structure", () => {
    const jar = $("heartJar");
    assert.equal(jar.tagName, "SECTION");
    assert.ok(jar.hasAttribute("hidden"), "hidden until the library is ready");
    assert.equal(jar.getAttribute("aria-labelledby"), "heartJarHeading");
    assert.equal($("jarVisual").getAttribute("aria-hidden"), "true");
    assert.equal($("heartAnnouncer").getAttribute("aria-live"), "polite");
    assert.equal($("heartJarHeading").tagName, "H2");
});

// ---- Styles ------------------------------------------------------------------------

test("the left column stacks its cards with the standard gap", () => {
    assert.equal(declared(".search-column", "display"), "flex");
    assert.equal(declared(".search-column", "flex-direction"), "column");
    assert.equal(declared(".search-column", "gap"), "var(--gap)");
    assert.equal(declared(".search-column", "min-width"), "0", "long words cannot widen the column");
});

test("responsive: one column by default, two from 720px, and visual order follows the document", () => {
    assert.equal(declared(".top-section", "grid-template-columns"), "minmax(0, 1fr)");
    assert.equal(declared(".top-section", "grid-template-columns", "@media (min-width: 720px)"), "repeat(2, minmax(0, 1fr))");
    const topRules = ALL.filter((r) => /top-section|search-column|search-section|add-section|heart-jar\b/.test(r.selector));
    for (const rule of topRules) {
        assert.doesNotMatch(rule.body, /(?:^|[;\s])(order|grid-row|grid-column|grid-area|float|position):/, `${rule.selector}: no reordering or repositioning`);
    }
});

test("the Heart Jar fills its column instead of centring itself above the page", () => {
    assert.equal(declared(".heart-jar", "margin"), "0");
    assert.equal(declared(".heart-jar", "max-width"), undefined);
    assert.equal(declared(".heart-jar", "display"), "flex", "its own internal layout is unchanged");
    assert.equal(declared(".heart-jar", "border"), "1px solid #d6ebfa");
});
