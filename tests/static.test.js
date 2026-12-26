// Source-level checks for the Phase 3 app: no HTML injection APIs, no inline
// handlers, module wiring that works on GitHub Pages, and no v1 leftovers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseHtml, loadIndexHtml } from "./support/fakeDom.js";
import { FIELD_INPUTS, FIELD_ERRORS } from "../js/render.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const jsFiles = readdirSync(join(root, "js")).filter((f) => f.endsWith(".js"));
const source = (file) => readFileSync(join(root, "js", file), "utf8");
// Code only: comments are dropped so documentation may name forbidden APIs.
const code = (file) => source(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

test("no module uses an HTML-parsing or code-evaluating API", () => {
    const forbidden = /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*["'`]|createContextualFragment|DOMParser/;
    for (const file of jsFiles) assert.doesNotMatch(code(file), forbidden, file);
});

test("only storageSafe.js writes or removes storage keys", () => {
    for (const file of jsFiles) {
        if (file === "storageSafe.js") continue;
        assert.doesNotMatch(code(file), /\.setItem\s*\(|\.removeItem\s*\(|\.clear\s*\(\s*\)/, file);
    }
});

test("no module touches the v1 `books` key except to read it (through storageKeys.LEGACY_KEY)", () => {
    for (const file of jsFiles) {
        if (file === "storageKeys.js") continue;
        assert.doesNotMatch(code(file), /getItem\s*\(\s*["'`]books["'`]/, file);
    }
});

test("every relative import names an existing .js file (browsers need the extension)", () => {
    for (const file of jsFiles) {
        for (const [, spec] of source(file).matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
            assert.ok(spec.startsWith("./"), `${file}: only relative imports (no packages): ${spec}`);
            assert.ok(spec.endsWith(".js"), `${file}: ${spec}`);
            assert.ok(existsSync(join(root, "js", spec)), `${file}: ${spec} exists`);
        }
    }
});

// Phase 4: every file is loaded with one ?v=<version>, through an import map
// for the modules, so a browser cache never mixes files of two versions. The
// import map is JSON data, the only inline <script> allowed.
const VERSIONED = /^(.+)\?v=([0-9A-Za-z.-]+)$/;

test("index.html: one module entry point, relative (works under /lilys-library/), no inline code or handlers", () => {
    const html = loadIndexHtml();
    const doc = parseHtml(html);
    const scripts = doc.documentElement.query({ tag: "script" });
    assert.equal(scripts.length, 2, "the import map, then the entry point");
    assert.equal(scripts[0].getAttribute("type"), "importmap");
    assert.equal(scripts[0].getAttribute("src"), null);
    assert.doesNotThrow(() => JSON.parse(scripts[0].textContent), "the import map is JSON data only");
    assert.equal(scripts[1].getAttribute("type"), "module");
    assert.match(scripts[1].getAttribute("src"), /^js\/app\.js\?v=/);
    assert.equal(scripts[1].textContent.trim(), "", "no inline script");
    for (const node of doc.documentElement.findAll(() => true)) {
        for (const name of node.attributes.keys()) {
            assert.ok(!name.startsWith("on"), `no inline ${name} on <${node.localName}>`);
            assert.notEqual(name, "style", `no inline style on <${node.localName}>`);
        }
    }
    assert.doesNotMatch(html, /https?:\/\//, "no external resources");
    assert.doesNotMatch(html, /script\.js/, "the v1 script is no longer loaded");
    const stylesheet = doc.documentElement.query({ tag: "link" }).find((l) => l.getAttribute("rel") === "stylesheet");
    assert.match(stylesheet.getAttribute("href"), /^style\.css\?v=/);
});

test("index.html: the stylesheet, entry point and every module share one version (no stale mixes)", () => {
    const doc = parseHtml(loadIndexHtml());
    const [mapScript, entry] = doc.documentElement.query({ tag: "script" });
    const stylesheet = doc.documentElement.query({ tag: "link" }).find((l) => l.getAttribute("rel") === "stylesheet");
    const version = VERSIONED.exec(entry.getAttribute("src"))[2];
    assert.equal(VERSIONED.exec(stylesheet.getAttribute("href"))[2], version, "stylesheet");
    const map = JSON.parse(mapScript.textContent);
    assert.deepEqual(Object.keys(map), ["imports"]);
    const modules = readdirSync(join(root, "js")).filter((f) => f.endsWith(".js")).sort();
    assert.deepEqual(Object.keys(map.imports).sort(), modules.map((m) => `./js/${m}`), "every module, and nothing else");
    for (const [from, to] of Object.entries(map.imports)) {
        assert.equal(to, `${from}?v=${version}`, `${from} maps to the same file at the current version`);
    }
});

test("index.html keeps the v1 page text, ids and controls", () => {
    const doc = parseHtml(loadIndexHtml());
    const text = doc.body.textContent.replace(/\s+/g, " ");
    for (const phrase of ["Lily's Library", "A cozy place to keep track of every adventure you've read.", "Made with love by your man❤️🩵", "Search your Library", "Add a Book", "Read Status:", "Results"]) {
        assert.ok(text.includes(phrase), phrase);
    }
    for (const id of ["authorInput", "searchButton", "addBookButton", "cancelButton", "results", ...Object.values(FIELD_INPUTS), ...Object.values(FIELD_ERRORS)]) {
        assert.ok(doc.getElementById(id), id);
    }
    const placeholders = Object.fromEntries(Object.values(FIELD_INPUTS).map((id) => [id, doc.getElementById(id).getAttribute("placeholder")]));
    assert.equal(placeholders.newTitleInput, "Enter the Title of the Book");
    assert.equal(placeholders.newAuthorInput, "Enter the Author's Name");
    assert.equal(placeholders.newRatingInput, "Enter a Rating (1-5)");
    assert.deepEqual(doc.getElementById("newReadInput").query({ tag: "option" }).map((o) => o.getAttribute("value")), ["unread", "read"]);
    assert.equal(doc.getElementById("authorInput").getAttribute("placeholder"), "Search books by title, author, series, or genre"); // Phase 4 adds genre
});

test("every form control has a label", () => {
    const doc = parseHtml(loadIndexHtml());
    const labelled = new Set(doc.documentElement.query({ tag: "label" }).map((l) => l.getAttribute("for")));
    for (const control of doc.body.findAll((n) => ["INPUT", "SELECT"].includes(n.tagName))) {
        assert.ok(labelled.has(control.id), `${control.id} has a <label for>`);
    }
});

test("the v1 global script is gone (it wrote the v1 `books` key); index.html, style.css remain", () => {
    assert.equal(existsSync(join(root, "script.js")), false);
    assert.ok(existsSync(join(root, "index.html")));
    assert.ok(existsSync(join(root, "style.css")));
});

test("style.css keeps the v1 light-blue look", () => {
    const css = readFileSync(join(root, "style.css"), "utf8");
    for (const rule of ["background-color: #EAF6FF", "color: #5AA9E6", "background-color: #87CEFA", "background-color: #5BB9F0"]) {
        assert.ok(css.includes(rule), rule);
    }
    assert.doesNotMatch(css, /@import|url\(/, "no external resources");
});
