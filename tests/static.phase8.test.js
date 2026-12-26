// Source-level checks for Phase 8: the homepage photo (referenced by path
// only: these tests never open, read or stat the image file), the unchanged
// homepage message, the .gitignore rules (the photo is no longer excluded),
// and the regrouped Add a Book form.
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
const PHOTO = "images/IMG_7542.jpeg";

/** The declarations of the (last) rule whose selector is exactly `selector`. */
function ruleBody(selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = [...css.matchAll(new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))];
    assert.ok(matches.length > 0, `a rule for ${selector}`);
    return matches.at(-1)[1];
}
const within = (node, ancestor) => {
    for (let n = node; n; n = n.parentNode) if (n === ancestor) return true;
    return false;
};

// ---- The homepage photo -----------------------------------------------------------

test("exactly one image: the approved photo, by its path, with the alt text", () => {
    const images = doc.documentElement.query({ tag: "img" });
    assert.equal(images.length, 1);
    const img = images[0];
    assert.equal(img.getAttribute("id"), "headerPhoto");
    assert.equal(img.getAttribute("src"), PHOTO, "the original file, referenced directly");
    assert.equal(img.getAttribute("alt"), "Lily and Troy");
    assert.equal(img.getAttribute("srcset"), null, "no other versions of the photo");
    assert.equal(img.getAttribute("loading"), null, "not lazy: it is at the top of the page");
    assert.equal(html.match(/IMG_7542\.jpeg/g).length, 1, "referenced once");
});

test("centred under the title and above the subtitles, with no caption", () => {
    const header = doc.body.query({ tag: "header" })[0];
    const img = $("headerPhoto");
    assert.ok(within(img, header));
    const order = header.children.map((n) => (n.tagName === "P" ? n.getAttribute("class") : n.tagName));
    assert.deepEqual(order, ["H1", "IMG", "subtitle", "subtitle"]);
    assert.equal(doc.documentElement.query({ tag: "figure" }).length, 0);
    assert.equal(doc.documentElement.query({ tag: "figcaption" }).length, 0);
});

test("the homepage message is unchanged and appears once", () => {
    const subtitles = doc.body.query({ attr: ["class", "subtitle"] }).map((n) => n.textContent.trim());
    assert.deepEqual(subtitles, ["A cozy place to keep track of every adventure you've read.", "Made with love by your man❤️🩵"]);
    assert.equal(html.split("Made with love by your man❤️🩵").length - 1, 1);
    assert.equal(html.split("Made with love").length - 1, 1, "no second message or caption");
});

test("the photo is framed like a print: whole, proportional, responsive, still", () => {
    const body = ruleBody(".header-photo");
    assert.match(body, /display:\s*block/);
    assert.match(body, /width:\s*clamp\(150px,\s*42vw,\s*220px\)/);
    assert.match(body, /max-width:\s*100%/);
    assert.match(body, /height:\s*auto/, "keeps its proportions");
    assert.match(body, /margin:\s*\S+\s+auto\s+\S+/, "centred");
    assert.match(body, /border:\s*6px solid var\(--surface\)/, "white print border");
    assert.match(body, /border-radius:\s*12px/);
    assert.match(body, /box-shadow:\s*var\(--shadow\)/);
    assert.doesNotMatch(body, /animation|transition|object-fit|aspect-ratio|filter/, "no motion, cropping or changes to the picture");
    assert.doesNotMatch(css, /header-photo[^{]*:hover/, "no hover effects");
});

test(".gitignore no longer excludes the homepage photo", () => {
    const lines = readFileSync(join(root, ".gitignore"), "utf8").split("\n").map((l) => l.trim());
    assert.ok(!lines.some((l) => l.includes("IMG_7542")), "the photo's path is not ignored");
    assert.ok(lines.includes("*.patch"), "earlier rules kept");
    assert.ok(lines.includes(".DS_Store"));
});

// ---- The Add a Book form ----------------------------------------------------------

test("two groups: the book, and your reading", () => {
    const groups = $("bookFieldset").query({ attr: ["class", "field-group"] });
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((g) => g.query({ tag: "legend" })[0].textContent), ["The book", "Your reading"]);
    const inGroup = (id) => groups.findIndex((g) => within($(id), g));
    for (const id of ["newTitleInput", "newAuthorInput", "newSeriesInput", "newGenreInput"]) assert.equal(inGroup(id), 0, id);
    for (const id of ["newReadInput", "newRatingInput", "newLastReadInput"]) assert.equal(inGroup(id), 1, id);
    assert.ok(within($("formError"), $("bookFieldset")), "the form-wide error is kept");
});

test("every label sits directly above its control, with its error, in one field", () => {
    for (const id of Object.values(FIELD_INPUTS)) {
        const field = $(id).parentNode;
        assert.match(field.getAttribute("class"), /\bfield\b/, id);
        const children = field.children;
        assert.equal(children[0].tagName, "LABEL", `${id}: label first`);
        assert.equal(children[0].getAttribute("for"), id);
        assert.equal(children[1], $(id), `${id}: control right after its label`);
        assert.ok(children.some((n) => n.getAttribute("id") === $(id).getAttribute("aria-describedby").split(" ").at(-1)), `${id}: error in the same field`);
    }
});

test("Series with Genre, and Read Status with Rating, are paired rows", () => {
    const rowOf = (id) => $(id).parentNode.parentNode;
    assert.equal(rowOf("newSeriesInput"), rowOf("newGenreInput"));
    assert.equal(rowOf("newReadInput"), rowOf("newRatingInput"));
    assert.equal(rowOf("newReadInput").getAttribute("class"), "field-row");
    assert.equal(rowOf("newSeriesInput").getAttribute("class"), "field-row");
    assert.match(ruleBody(".field-row"), /flex-wrap:\s*wrap/, "pairs stack on narrow cards");
    assert.match(ruleBody(".field-row > .field"), /flex:\s*1 1 170px/);
    assert.match(ruleBody(".field-row > .field"), /min-width:\s*0/);
});

test("Rating explains when it is required", () => {
    assert.equal($("newRatingHint").textContent, "Required for books you've read.");
    assert.equal($("newRatingInput").getAttribute("aria-describedby"), "newRatingHint newRatingError");
});

test("Last Read is hidden while Unread is chosen, unless it shows an error", () => {
    const field = $("newLastReadInput").parentNode;
    assert.match(field.getAttribute("class"), /\bfield-last-read\b/);
    assert.equal(field.getAttribute("hidden"), null, "CSS hides it, so its value is still read and saved");
    const rule = /#bookForm:has\(#newReadInput option\[value="unread"\]:checked\) \.field-last-read:not\(:has\(\[aria-invalid="true"\]\)\)\s*\{([^}]*)\}/.exec(css);
    assert.ok(rule, "the Unread rule");
    assert.match(rule[1], /display:\s*none/);
});

test("placeholders: the v1 hints are kept; Series is shortened to fit its half-width field", () => {
    assert.equal($("newTitleInput").getAttribute("placeholder"), "Enter the Title of the Book");
    assert.equal($("newAuthorInput").getAttribute("placeholder"), "Enter the Author's Name");
    assert.equal($("newSeriesInput").getAttribute("placeholder"), "Enter the series");
    assert.equal($("newGenreInput").getAttribute("placeholder"), "Genre");
    assert.equal($("newRatingInput").getAttribute("placeholder"), "Enter a Rating (1-5)");
});
