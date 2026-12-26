// Regenerates the history-derived test fixtures by running the app's REAL
// historical script.js files (read with `git show <commit>:script.js`) inside
// a minimal simulated browser, then capturing what each version wrote to
// localStorage. Nothing here is hand-typed book data: every stored value is
// produced by the original code paths (add, edit, favorite, delete).
//
// Usage (from the repo root):  node tests/tools/simulate-history.mjs
// Output: tests/fixtures/starters.json, starters-touched.json,
//         history-shapes.json, mixed-history.json
//
// This is a developer tool. It is not run by `npm test` and is never loaded by
// the app. It needs the full git history to be available.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixturesDir = join(repoRoot, "tests", "fixtures");

// Every commit that had localStorage support, oldest first.
const HISTORY = [
    "82c469d", "8a06256", "f5cb1d8", "c94c9ab", "100843b", "58cac69",
    "d84d3f8", "4d3d9b5", "48eba4b", "0e364ab", "58f5194", "436bfac"
];

function gitShow(commit, path) {
    return execFileSync("git", ["show", `${commit}:${path}`], {
        cwd: repoRoot,
        encoding: "utf8"
    });
}

// ---- Minimal browser emulation -------------------------------------------

function parseControls(html) {
    const controls = {};
    for (const m of html.matchAll(/<(input|select|button|div)\b([^>]*)>/g)) {
        const attrs = m[2];
        const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
        if (!id) continue;
        const type = m[1] === "input"
            ? (/\btype="([^"]+)"/.exec(attrs)?.[1] ?? "text")
            : m[1];
        controls[id] = { tag: m[1], type, options: [] };
    }
    for (const m of html.matchAll(/<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
        controls[m[1]].options = [...m[2].matchAll(/<option\s+value="([^"]*)"/g)].map((x) => x[1]);
    }
    return controls;
}

const VALID_FLOAT = /^-?(\d+(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/;

function isHtmlDate(s) {
    const m = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return false;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    return d <= dim;
}

// Mirrors the HTML value-setter sanitization rules that produced the legacy
// artifacts: text inputs turn undefined into "undefined"; number and date
// inputs turn anything invalid into ""; selects fall back to "".
function sanitize(spec, v) {
    const s = v === null ? "" : String(v);
    switch (spec.type) {
        case "number": return VALID_FLOAT.test(s) ? s : "";
        case "date": return isHtmlDate(s) ? s : "";
        case "select": return spec.options.includes(s) ? s : "";
        default: return s;
    }
}

function makeElement(spec) {
    let value = spec.tag === "select" ? (spec.options[0] ?? "") : "";
    const listeners = {};
    return {
        innerHTML: "",
        textContent: "",
        style: {},
        get value() { return value; },
        set value(v) { value = sanitize(spec, v); },
        addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
        dispatch(type) { for (const fn of listeners[type] ?? []) fn.call(this, { type }); }
    };
}

function runVersion(commit, store) {
    const controls = parseControls(gitShow(commit, "index.html"));
    const elements = {};
    for (const [id, spec] of Object.entries(controls)) elements[id] = makeElement(spec);

    const context = vm.createContext({
        // Old versions logged the book array; keep the tool's output quiet.
        console: { log() {}, warn() {}, error: console.error },
        document: { getElementById: (id) => elements[id] ?? null },
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => { store.set(k, String(v)); },
            removeItem: (k) => { store.delete(k); }
        },
        alert: (msg) => { throw new Error(`${commit}: unexpected alert: ${msg}`); },
        confirm: () => true
    });
    vm.runInContext(gitShow(commit, "script.js"), context, { filename: `${commit}/script.js` });

    const app = {
        commit,
        fill(values) {
            for (const [id, v] of Object.entries(values)) {
                if (!elements[id]) throw new Error(`${commit}: no element #${id}`);
                elements[id].value = v;
            }
            return app;
        },
        click(id) { elements[id].dispatch("click"); return app; },
        call(fn, ...args) { context[fn](...args); return app; },
        indexOf(title) {
            const i = vm.runInContext(`books.findIndex((b) => b.title === ${JSON.stringify(title)})`, context);
            if (i < 0) throw new Error(`${commit}: no book titled ${title}`);
            return i;
        },
        starterList() {
            // The starter array this version would use with empty storage.
            return vm.runInContext("JSON.stringify(typeof starterBooks !== 'undefined' ? starterBooks : books)", context);
        },
        stored() {
            const raw = store.get("books");
            return raw === undefined ? null : JSON.parse(raw);
        },
        lastStoredBook() { const s = app.stored(); return s[s.length - 1]; }
    };
    return app;
}

// ---- 1. Starter variants -------------------------------------------------

const variantsByJson = new Map();
for (const commit of HISTORY) {
    const json = runVersion(commit, new Map()).starterList();
    if (!variantsByJson.has(json)) variantsByJson.set(json, []);
    variantsByJson.get(json).push(commit);
}
if (variantsByJson.size !== 4) throw new Error(`expected 4 starter variants, found ${variantsByJson.size}`);

// Label variants A-D in order of first appearance.
const variantInfo = {};
const labels = ["A", "B", "C", "D"];
[...variantsByJson.entries()].forEach(([json, commits], i) => {
    variantInfo[labels[i]] = { commits, list: JSON.parse(json) };
});

// Prove each variant can actually be SAVED untouched, through a real no-op
// sequence in the first version that could do it.
const noOpSave = {
    A: (store) => runVersion("f5cb1d8", store)
        .fill({ newTitleInput: "Temp", newAuthorInput: "Temp" }).click("addBookButton")
        .call("deleteBook", 6),
    B: (store) => runVersion("d84d3f8", store).call("toggleFavorite", 0).call("toggleFavorite", 0),
    C: (store) => runVersion("48eba4b", store).call("toggleFavorite", 0).call("toggleFavorite", 0),
    D: (store) => runVersion("436bfac", store).call("toggleFavorite", 0).call("toggleFavorite", 0)
};
const starters = { variants: {} };
for (const label of labels) {
    const store = new Map();
    const app = noOpSave[label](store);
    const saved = app.stored();
    if (JSON.stringify(saved) !== JSON.stringify(variantInfo[label].list)) {
        throw new Error(`variant ${label}: no-op save differs from starter list`);
    }
    starters.variants[label] = {
        usedByCommits: variantInfo[label].commits,
        savedBy: `no-op actions in ${app.commit} (stored value equals the untouched starter list)`,
        data: saved
    };
}

// ---- 2. Starter variants with one real modification ----------------------

const touchedRecipes = [
    ["A", "add one book (82c469d)", (s) => runVersion("82c469d", s)
        .fill({ newTitleInput: "Anne of Green Gables", newAuthorInput: "L.M. Montgomery" }).click("addBookButton")],
    ["B", "toggle favorite once (d84d3f8)", (s) => runVersion("d84d3f8", s).call("toggleFavorite", 2)],
    ["C", "toggle favorite once (48eba4b)", (s) => runVersion("48eba4b", s).call("toggleFavorite", 5)],
    ["D", "toggle favorite once (436bfac)", (s) => runVersion("436bfac", s).call("toggleFavorite", 0)],
    ["D", "edit one rating 2 -> 3 (436bfac)", (s) => {
        const app = runVersion("436bfac", s);
        return app.call("editBook", app.indexOf("The Fellowship of the Ring"))
            .fill({ newRatingInput: 3 }).click("addBookButton");
    }],
    ["D", "delete one book (436bfac)", (s) => runVersion("436bfac", s).call("deleteBook", 5)]
];
const touched = touchedRecipes.map(([variant, action, recipe]) => {
    const store = new Map();
    const app = recipe(store);
    return { variant, action, data: app.stored() };
});

// ---- 3 & 4. One user's library, carried through every version -------------

const store = new Map();
const shapes = [];
const steps = [];
function step(commit, description, fn) {
    const app = runVersion(commit, store);
    const before = app.stored();
    fn(app);
    steps.push({ commit, description });
    return { app, before };
}
function recordShape(app, action, book) {
    shapes.push({ commit: app.commit, action, book });
}

step("82c469d", "add a book (title + author only)", (app) => {
    app.fill({ newTitleInput: "Anne of Green Gables", newAuthorInput: "L.M. Montgomery" }).click("addBookButton");
    recordShape(app, "add", app.lastStoredBook());
});
step("100843b", "add a book with the rating left empty, then one rated 4", (app) => {
    app.fill({ newTitleInput: "Pride and Prejudice", newAuthorInput: "Jane Austen", newRatingInput: "" }).click("addBookButton");
    recordShape(app, "add (rating left empty)", app.lastStoredBook());
    app.fill({ newTitleInput: "Little Women", newAuthorInput: "Louisa May Alcott", newRatingInput: 4 }).click("addBookButton");
    recordShape(app, "add", app.lastStoredBook());
});
step("58cac69", "add a dated book, then an undated one", (app) => {
    app.fill({ newTitleInput: "Matilda", newAuthorInput: "Roald Dahl", newRatingInput: 5, newLastReadInput: "2026-07-16" }).click("addBookButton");
    recordShape(app, "add", app.lastStoredBook());
    app.fill({ newTitleInput: "Holes", newAuthorInput: "Louis Sachar", newRatingInput: 3, newLastReadInput: "" }).click("addBookButton");
    recordShape(app, "add (no date)", app.lastStoredBook());
});
step("d84d3f8", "favorite a starter book, add a book", (app) => {
    app.call("toggleFavorite", app.indexOf("The Hobbit"));
    app.fill({ newTitleInput: "Coraline", newAuthorInput: "Neil Gaiman", newRatingInput: 4, newLastReadInput: "2026-07-20" }).click("addBookButton");
    recordShape(app, "add", app.lastStoredBook());
});
step("4d3d9b5", "add a standalone book and a series book", (app) => {
    app.fill({ newTitleInput: "Wonder", newAuthorInput: "R.J. Palacio", newSeriesInput: "", newRatingInput: 5, newLastReadInput: "2026-07-24" }).click("addBookButton");
    recordShape(app, "add (standalone)", app.lastStoredBook());
    app.fill({ newTitleInput: "The Name of the Wind", newAuthorInput: "Patrick Rothfuss", newSeriesInput: "The Kingkiller Chronicle", newRatingInput: 5, newLastReadInput: "2026-07-25" }).click("addBookButton");
    recordShape(app, "add (series)", app.lastStoredBook());
});
step("0e364ab", "edit-save a pre-series book without changing anything", (app) => {
    const i = app.indexOf("Anne of Green Gables");
    app.call("editBook", i).click("addBookButton");
    recordShape(app, "edit-save of a title+author-only book (bug artifacts)", app.stored()[i]);
});
step("58f5194", "edit-save a starter book; add a book with a genre", (app) => {
    const i = app.indexOf("Mistborn");
    app.call("editBook", i).click("addBookButton");
    recordShape(app, "edit-save of a pre-genre book (bug artifacts)", app.stored()[i]);
    app.fill({ newTitleInput: "Circe", newAuthorInput: "Madeline Miller", newSeriesInput: "", newGenreInput: "Mythology", newRatingInput: 4, newLastReadInput: "2026-09-10" }).click("addBookButton");
    recordShape(app, "add", app.lastStoredBook());
});
step("436bfac", "add unread and read books; edit-save an older book", (app) => {
    app.fill({ newTitleInput: "Project Hail Mary", newAuthorInput: "Andy Weir", newSeriesInput: "", newGenreInput: "Science Fiction", newReadInput: "unread", newRatingInput: "", newLastReadInput: "" }).click("addBookButton");
    recordShape(app, "add (unread, no rating)", app.lastStoredBook());
    app.fill({ newTitleInput: "Piranesi", newAuthorInput: "Susanna Clarke", newSeriesInput: "", newGenreInput: "Fantasy", newReadInput: "read", newRatingInput: 5, newLastReadInput: "2026-09-19" }).click("addBookButton");
    recordShape(app, "add (read)", app.lastStoredBook());
    const i = app.indexOf("Holes");
    app.call("editBook", i).click("addBookButton");
    recordShape(app, "edit-save of a pre-read-status book", app.stored()[i]);
});

// ---- Write fixtures --------------------------------------------------------

const provenance = {
    generatedBy: "tests/tools/simulate-history.mjs",
    note: "Produced by executing the historical script.js files from git. Do not edit by hand; regenerate instead."
};
function write(name, body) {
    writeFileSync(join(fixturesDir, name), JSON.stringify({ ...provenance, ...body }, null, 2) + "\n");
    console.log(`wrote tests/fixtures/${name}`);
}
write("starters.json", starters);
write("starters-touched.json", { cases: touched });
write("history-shapes.json", { shapes });
write("mixed-history.json", { steps, data: JSON.parse(store.get("books")) });
