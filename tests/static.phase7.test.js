// Source-level checks for Phase 7: page landmarks and the skip link, visible
// field labels, a mobile-first layout with no fixed widths, touch-target and
// focus rules, motion only where welcome, and WCAG AA contrast for every
// colour pair the stylesheet uses (computed from its custom properties).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseHtml, loadIndexHtml } from "./support/fakeDom.js";
import { FIELD_INPUTS } from "../js/render.js";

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
const variables = Object.fromEntries([...blockAt(css, css.indexOf(":root")).matchAll(/--([a-z-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const colour = (value) => {
    const v = value.trim();
    const resolved = v.startsWith("var(") ? variables[v.slice(6, -1)] : v;
    if (resolved === "white") return "#FFFFFF";
    if (/^#[0-9A-Fa-f]{3}$/.test(resolved ?? "")) return `#${[...resolved.slice(1)].map((c) => c + c).join("")}`;
    assert.match(resolved ?? "", /^#[0-9A-Fa-f]{6}$/, `a hex colour: ${value}`);
    return resolved;
};
function luminance(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
    const [x, y] = [luminance(colour(a)), luminance(colour(b))].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
};
const declared = (selector, property) => {
    const found = ruleFor(selector).map((r) => new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(r.body)).filter(Boolean);
    assert.ok(found.length > 0, `${selector} sets ${property}`);
    return found.at(-1)[1].trim();
};

// ---- Structure ------------------------------------------------------------------

test("landmarks: a header with the title, and everything else in <main>", () => {
    const header = doc.body.query({ tag: "header" });
    assert.equal(header.length, 1);
    assert.equal(header[0].query({ tag: "h1" })[0].textContent, "Lily's Library");
    const main = doc.body.query({ tag: "main" });
    assert.equal(main.length, 1);
    for (const id of ["statusBanner", "messages", "heartJar", "searchForm", "bookForm", "library", "results", "backupSection"]) {
        let inside = false;
        for (let n = $(id); n; n = n.parentNode) if (n === main[0]) inside = true;
        assert.ok(inside, `#${id} is inside <main>`);
    }
});

test("a skip link comes first and jumps to the books", () => {
    const first = doc.body.children[0];
    assert.equal(first.tagName, "A");
    assert.equal(first.getAttribute("class"), "skip-link");
    assert.equal(first.getAttribute("href"), "#library");
    assert.equal(first.textContent, "Skip to your books");
    const target = $("library");
    assert.equal(target.getAttribute("tabindex"), "-1", "focusable by the link, not in the tab order");
    assert.ok(declared(".skip-link:focus", "top"), "shown when focused");
});

test("the books are a labelled section, and Backup & Restore comes after them", () => {
    const library = $("library");
    assert.equal(library.tagName, "SECTION");
    assert.equal(library.getAttribute("aria-labelledby"), "resultsHeading");
    assert.equal($("resultsHeading").textContent, "Results");
    for (const id of ["resultCount", "searchNote", "results"]) {
        let inside = false;
        for (let n = $(id); n; n = n.parentNode) if (n === library) inside = true;
        assert.ok(inside, `#${id} is in the library section`);
    }
    assert.ok(html.indexOf('id="results"') < html.indexOf('id="backupSection"'));
    assert.ok(html.indexOf('id="bookForm"') < html.indexOf('id="library"'));
});

test("every book field has a visible label (placeholders stay as hints)", () => {
    const labels = doc.documentElement.query({ tag: "label" });
    const expected = {
        newTitleInput: "Title:", newAuthorInput: "Author:", newSeriesInput: "Series:", newGenreInput: "Genre:",
        newReadInput: "Read Status:", newRatingInput: "Rating (1-5):", newLastReadInput: "Last Read date:"
    };
    for (const id of Object.values(FIELD_INPUTS)) {
        const label = labels.filter((l) => l.getAttribute("for") === id);
        assert.equal(label.length, 1, id);
        assert.doesNotMatch(label[0].getAttribute("class") ?? "", /visually-hidden/, `${id}: label is visible`);
        assert.equal(label[0].textContent.trim(), expected[id]);
    }
});

// ---- Layout ---------------------------------------------------------------------

test("border-box sizing everywhere, and no fixed pixel widths on form controls", () => {
    assert.match(declared("*", "box-sizing"), /border-box/);
    for (const rule of ALL.filter((r) => /(^|[\s,])(input|select)\b/.test(r.selector) && !/visually-hidden/.test(r.selector))) {
        assert.doesNotMatch(rule.body, /(?:^|[;\s])width:\s*\d+px/, `${rule.selector}: no fixed width`);
    }
    assert.equal(declared("input", "width"), "100%");
    assert.equal(declared("select", "width"), "100%");
});

test("mobile first: one column by default, two only from 720px", () => {
    assert.equal(ruleFor(".top-section").find((r) => r.media === null).body.match(/grid-template-columns:\s*([^;]+);/)[1], "minmax(0, 1fr)");
    assert.equal(ruleFor("#results").find((r) => r.media === null).body.match(/grid-template-columns:\s*([^;]+);/)[1], "minmax(0, 1fr)");
    const twoColumn = ALL.filter((r) => /grid-template-columns:\s*repeat\(2/.test(r.body));
    assert.ok(twoColumn.length >= 2);
    for (const rule of twoColumn) assert.match(rule.media ?? "", /min-width:\s*720px/, `${rule.selector}: two columns only on wide screens`);
});

test("long words wrap instead of widening the page", () => {
    assert.equal(declared(".book-card", "overflow-wrap"), "anywhere");
    assert.equal(declared(".book-card", "min-width"), "0");
    assert.match(declared("body", "padding"), /clamp\(/, "smaller page padding on phones");
});

// ---- Controls -------------------------------------------------------------------

test("touch targets: buttons and fields are at least 44px", () => {
    assert.equal(variables.target, "44px");
    for (const selector of ["button", "input"]) assert.equal(declared(selector, "min-height"), "var(--target)", selector);
    assert.equal(declared("button", "min-width"), "var(--target)");
    for (const rule of ALL) {
        const m = /(?:^|[;\s])min-height:\s*(\d+)px/.exec(rule.body);
        if (m && !/visually-hidden/.test(rule.selector)) assert.ok(Number(m[1]) >= 44, `${rule.selector}: min-height ${m[1]}px`);
    }
});

test("fields use 16px text (readable; no zoom on iPhone)", () => {
    const input = ruleFor("input").find((r) => r.body.includes("font-size"));
    assert.match(input.body, /font-size:\s*16px/);
    assert.match(input.selector, /select/);
});

test("every control shows a focus ring in a colour with enough contrast", () => {
    const focus = ruleFor("input:focus");
    assert.equal(focus.length, 1);
    assert.match(focus[0].selector, /button:focus-visible/);
    assert.match(focus[0].selector, /select:focus/);
    assert.match(focus[0].body, /outline:\s*3px solid var\(--focus\)/);
    assert.ok(contrast("var(--focus)", "var(--page)") >= 3);
    assert.ok(contrast("var(--focus)", "var(--surface)") >= 3);
});

// ---- Motion ---------------------------------------------------------------------

test("the card lift happens only on hover devices with motion allowed", () => {
    const lifts = ALL.filter((r) => r.selector.includes(".book-card:hover") && /transform/.test(r.body));
    assert.equal(lifts.length, 1);
    assert.match(lifts[0].media ?? "", /hover:\s*hover/);
    assert.match(lifts[0].media ?? "", /prefers-reduced-motion:\s*no-preference/);
});

// ---- Contrast (WCAG AA) ---------------------------------------------------------

test("text colour pairs meet 4.5:1 (3:1 for large headings), borders 3:1", () => {
    const pairs = [
        ["body text on the page", "var(--text)", "var(--page)", 4.5],
        ["muted text on white", "var(--muted)", "var(--surface)", 4.5],
        ["muted text on the page", "var(--muted)", "var(--page)", 4.5],
        ["placeholder on white", "var(--placeholder)", "var(--surface)", 4.5],
        ["large heading on the page", "var(--heading)", "var(--page)", 3],
        ["heading on white", "var(--heading)", "var(--surface)", 4.5],
        ["primary button text", "var(--on-light)", "var(--brand-light)", 4.5],
        ["primary button text on hover", "var(--on-light)", "var(--brand-hover)", 4.5],
        ["secondary button text", "white", "var(--strong-blue)", 4.5],
        ["secondary button text on hover", "white", "var(--strong-blue-hover)", 4.5],
        ["outlined button text", "var(--strong-blue-hover)", "var(--surface)", 4.5],
        ["danger text on white", "var(--danger)", "var(--surface)", 4.5],
        ["danger text on its hover", "var(--danger)", "var(--danger-soft)", 4.5],
        ["field borders on white", "var(--border)", "var(--surface)", 3],
        ["danger borders on white", "var(--danger-border)", "var(--surface)", 3]
    ];
    for (const [name, fg, bg, min] of pairs) {
        const ratio = contrast(fg, bg);
        assert.ok(ratio >= min, `${name}: ${ratio.toFixed(2)}:1 (needs ${min}:1)`);
    }
});

test("the rules actually use those colours", () => {
    assert.equal(declared("button", "color"), "var(--on-light)");
    assert.equal(declared("button", "background-color"), "#87CEFA", "the v1 light blue stays");
    assert.equal(declared("button:hover", "background-color"), "#5BB9F0");
    assert.equal(declared(".secondary-button", "color"), "white");
    assert.equal(declared(".secondary-button", "background-color"), "var(--strong-blue)");
    assert.equal(declared("h1", "color"), "var(--heading)");
    assert.equal(declared("input::placeholder", "color"), "var(--placeholder)");
    assert.match(declared("input", "border"), /var\(--border\)/);
    assert.equal(declared(".book-card button[data-action=\"delete\"]", "color"), "var(--danger)");
    assert.equal(declared(".heart-jar-heading", "color"), "var(--heading)");
    assert.ok(contrast(declared(".heart-count", "color"), "#FFFFFF") >= 4.5, "heart count");
    assert.ok(contrast(declared(".jar-more", "color"), "#FFFFFF") >= 4.5, "+N more");
    assert.ok(contrast(declared(".heart-jar-caption", "color"), "#FFFFFF") >= 4.5, "caption");
});

test("the v1 light-blue identity is kept", () => {
    assert.equal(variables.page, "#EAF6FF");
    assert.equal(variables.brand, "#5AA9E6");
    assert.equal(variables["brand-light"], "#87CEFA");
    assert.equal(declared("body", "background-color"), "#EAF6FF");
    assert.equal(declared(".site-header h1::after", "background-color"), "#5AA9E6");
});
