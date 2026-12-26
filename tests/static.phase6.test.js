// Source-level checks for Phase 6: the Heart Jar's markup, its CSS
// animations, a reduced-motion rule that stops only the jar's animations,
// the cache version, and that the heart logic stayed where it was.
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
const jsCode = (file) => readFileSync(join(root, "js", file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

/** The body of an at-rule or rule block starting at `start` (balanced braces). */
function blockAt(text, start) {
    const open = text.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
    }
    throw new Error("unbalanced CSS");
}

const reducedMotionBlocks = () => [...css.matchAll(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/g)].map((m) => blockAt(css, m.index));

test("the Heart Jar section: hidden until rendered, labelled, decorative picture, polite announcer", () => {
    const section = $("heartJar");
    assert.ok(section);
    assert.equal(section.tagName, "SECTION");
    assert.ok(section.hasAttribute("hidden"), "hidden until the library is open");
    assert.equal(section.getAttribute("aria-labelledby"), "heartJarHeading");
    assert.equal($("heartJarHeading").textContent, "Lily's Heart Jar");
    assert.equal($("heartJarCaption").textContent, "Every eligible book earns a heart. Hearts stay forever.");
    assert.equal($("jarVisual").getAttribute("aria-hidden"), "true");
    for (const id of ["jarHearts", "jarMore", "heartCount", "heartJarEmpty", "heartAnnouncer"]) assert.ok($(id), id);
    assert.equal($("heartAnnouncer").getAttribute("aria-live"), "polite");
    assert.match($("heartAnnouncer").getAttribute("class"), /visually-hidden/);
    assert.ok($("jarMore").hasAttribute("hidden"));
    assert.ok($("heartJarEmpty").hasAttribute("hidden"));
});

test("the jar sits above the library, never inside it, and is drawn without images or SVG", () => {
    assert.ok(html.indexOf('id="heartJar"') < html.indexOf('id="results"'));
    const jarHtml = html.slice(html.indexOf('id="heartJar"'), html.indexOf("</section>", html.indexOf('id="heartJar"')));
    assert.doesNotMatch(jarHtml, /<(?:img|svg|canvas|script)\b/);
});

test("hearts fill the jar from the bottom", () => {
    assert.match(blockAt(css, css.indexOf(".jar-hearts")), /flex-wrap:\s*wrap-reverse/);
});

test("the drop and glow animations exist and are short", () => {
    assert.match(css, /@keyframes\s+heart-drop\b/);
    assert.match(css, /@keyframes\s+jar-glow\b/);
    const durations = [...css.matchAll(/animation:\s*(?:heart-drop|jar-glow)\s+([\d.]+)s/g)].map((m) => Number(m[1]));
    assert.equal(durations.length, 2);
    for (const seconds of durations) assert.ok(seconds > 0 && seconds <= 1.5, `${seconds}s`);
});

test("reduced motion turns off the jar's animations, and only the jar's", () => {
    const blocks = reducedMotionBlocks();
    assert.equal(blocks.length, 1, "one reduced-motion block");
    const block = blocks[0];
    assert.match(block, /\.heart-new[\s\S]*\.jar-celebrate\s*\{[^}]*animation:\s*none/);
    const selectors = [...block.matchAll(/([^{}]+)\{/g)].flatMap((m) => m[1].split(",").map((s) => s.trim()));
    for (const selector of selectors) {
        assert.match(selector, /^\.(?:heart-new|jar-celebrate)$/, `only jar selectors (found "${selector}")`);
    }
    assert.doesNotMatch(block, /\bbutton\b|\*|\bbody\b|\bhtml\b|transition/, "buttons and app-wide transitions untouched");
});

test("the existing button and card transitions are still there", () => {
    assert.match(blockAt(css, css.search(/(^|\n)button\s*\{/)), /transition:\s*background-color 0\.2s/);
    assert.match(css, /transition:\s*transform 0\.2s/);
});

test("every cache version reference is 2.0.0-phase8", () => {
    const versions = [...html.matchAll(/\?v=([0-9A-Za-z.-]+)/g)].map((m) => m[1]);
    assert.ok(versions.length >= 20);
    assert.deepEqual([...new Set(versions)], ["2.0.0-phase8"]);
});

test("the view and controller never decide hearts: no heart logic outside hearts.js", () => {
    for (const file of ["view.js", "render.js", "controller.js", "text.js"]) {
        assert.doesNotMatch(jsCode(file), /maybeAwardHeart|heartCount\s*\(|from\s+["']\.\/hearts\.js["']/, file);
    }
    // The count shown is the store's.
    assert.match(jsCode("view.js"), /snapshot\.heartCount/);
    // Celebrations come only from a successful save's awarded list.
    assert.match(jsCode("controller.js"), /result\.ok === true && Array\.isArray\(result\.awarded\)/);
});
