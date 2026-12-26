// Phase 4 search and status filter (pure module): fields, case, accents,
// several words, missing or malformed fields, filters, and both together.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    searchBooks, findBooks, foldText, searchTerms, normalizeFilter, matchesSearch, matchesFilter,
    SEARCHED_FIELDS, STATUS_FILTERS
} from "../js/search.js";
import { frozenCopy } from "./helpers.js";

const BOOKS = frozenCopy([
    { id: "hobbit", title: "The Hobbit", author: "J.R.R. Tolkien", series: "Middle-earth", genre: "Fantasy", status: "read" },
    { id: "empire", title: "The Final Empire", author: "Brandon Sanderson", series: "Mistborn", genre: "Fantasy", status: "unread" },
    { id: "piranesi", title: "Piranesi", author: "Susanna Clarke", series: "", genre: "Literary Mystery", status: "read" },
    { id: "amelie", title: "Le Fabuleux Destin d’Amélie", author: "Guillaume Laurant", series: "", genre: "Roman", status: "unread" },
    { id: "niño", title: "El Niño", author: "José Saramago", series: "Ensayo Sobre", genre: "Ficción", status: "read" },
    { id: "smilla", title: "Frøken Smillas Fornemmelse for Sne", author: "Peter Høeg", series: "", genre: "Krimi", status: "unread" },
    { id: "strasse", title: "Die Straße", author: "Łucja Wąs", series: "", genre: "Prosa", status: "read" }
]);
const ids = (list) => list.map((b) => b.id);

describe("fields searched", () => {
    test("title, author, series and genre each match", () => {
        assert.deepEqual(SEARCHED_FIELDS, ["title", "author", "series", "genre"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "hobbit")), ["hobbit"], "title");
        assert.deepEqual(ids(searchBooks(BOOKS, "sanderson")), ["empire"], "author");
        assert.deepEqual(ids(searchBooks(BOOKS, "mistborn")), ["empire"], "series");
        assert.deepEqual(ids(searchBooks(BOOKS, "mystery")), ["piranesi"], "genre");
        assert.deepEqual(ids(searchBooks(BOOKS, "fantasy")), ["hobbit", "empire"], "genre, several books, library order");
    });

    test("other fields (id, status, rating, extra) are not searched", () => {
        const books = frozenCopy([{ id: "unread-secret", title: "A", author: "", series: "", genre: "", status: "unread", rating: 5, extra: { note: "hidden" } }]);
        for (const text of ["secret", "unread", "5", "hidden"]) assert.deepEqual(searchBooks(books, text), [], text);
    });
});

describe("case and accents", () => {
    test("case-insensitive in both directions", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "TOLKIEN")), ["hobbit"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "tHe HoBbIt")), ["hobbit"]);
    });

    test("accents are ignored in the book and in the search", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "amelie")), ["amelie"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "AMÉLIE")), ["amelie"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "nino")), ["niño"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "jose")), ["niño"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "ficcion")), ["niño"], "genre with an accent");
        assert.deepEqual(ids(searchBooks(BOOKS, "Hobbít")), ["hobbit"], "an accent typed where the book has none");
    });

    test("letters without a decomposition are folded too (ø, ł, ß)", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "hoeg")), ["smilla"], "Høeg: ø folds to o");
        assert.deepEqual(ids(searchBooks(BOOKS, "hog")), [], "the e is still there");
        assert.deepEqual(ids(searchBooks(BOOKS, "froken")), ["smilla"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "lucja was")), ["strasse"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "strasse")), ["strasse"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "STRASSE")), ["strasse"]);
    });

    test("composed and decomposed forms of the same letter match each other", () => {
        const composed = "Am\u00e9lie";
        const decomposed = "Ame\u0301lie";
        assert.notEqual(composed, decomposed);
        assert.deepEqual(ids(searchBooks(BOOKS, decomposed)), ["amelie"]);
        const books = frozenCopy([{ id: "d", title: decomposed, author: "", series: "", genre: "" }]);
        assert.deepEqual(ids(searchBooks(books, composed)), ["d"]);
    });

    test("apostrophes (straight or curly) are ignored", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "d'amelie")), ["amelie"], "straight vs curly");
        assert.deepEqual(ids(searchBooks(BOOKS, "damelie")), ["amelie"], "left out");
    });

    test("foldText", () => {
        assert.equal(foldText("  Élan   VITAL\t"), "elan vital");
        assert.equal(foldText("ﬁne"), "fine", "compatibility forms (ligatures)");
        assert.equal(foldText("Œuvre Æsir"), "oeuvre aesir");
        for (const value of [undefined, null, 42, {}, [], true]) assert.equal(foldText(value), "");
    });
});

describe("several words", () => {
    test("every word must match, each in any field, in any order", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "tolkien hobbit")), ["hobbit"], "author + title");
        assert.deepEqual(ids(searchBooks(BOOKS, "hobbit tolkien")), ["hobbit"], "order does not matter");
        assert.deepEqual(ids(searchBooks(BOOKS, "fantasy mistborn")), ["empire"], "genre + series");
        assert.deepEqual(ids(searchBooks(BOOKS, "fantasy clarke")), [], "a word that matches nothing excludes the book");
    });

    test("extra spaces, tabs and line breaks between words are ignored", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "  the \t  final\n empire  ")), ["empire"]);
        assert.deepEqual(searchTerms("  the \t final  "), ["the", "final"]);
        assert.deepEqual(searchTerms("   "), []);
    });

    test("a word matches part of a field; repeated words are fine", () => {
        assert.deepEqual(ids(searchBooks(BOOKS, "pira pira")), ["piranesi"]);
        assert.deepEqual(ids(searchBooks(BOOKS, "middle-earth")), ["hobbit"], "a hyphen is kept as typed");
    });

    test("special characters are matched literally, not as patterns", () => {
        const odd = frozenCopy([{ id: "x", title: "C++ (2nd ed.) [draft]*", author: "", series: "", genre: "" }]);
        assert.deepEqual(ids(searchBooks(odd, "c++ [draft]*")), ["x"]);
        assert.deepEqual(ids(searchBooks(odd, ".* ^$")), []);
    });
});

describe("missing or malformed fields never break search", () => {
    const ODD = frozenCopy([
        { id: "missing" },
        { id: "nulls", title: null, author: null, series: null, genre: null },
        { id: "numbers", title: 1984, author: { name: "Orwell" }, series: ["x"], genre: true },
        { id: "fine", title: "Orwell's Essays", author: "", series: "", genre: "" }
    ]);

    test("non-text fields are skipped; text fields still match", () => {
        assert.deepEqual(ids(searchBooks(ODD, "orwell")), ["fine"]);
        assert.deepEqual(ids(searchBooks(ODD, "1984")), []);
        assert.deepEqual(ids(searchBooks(ODD, "")), ["missing", "nulls", "numbers", "fine"], "an empty search lists every book");
    });

    test("entries that are not books, and a missing list, are handled", () => {
        const list = [null, undefined, "text", 7, { id: "ok", title: "Ok", status: "read" }];
        assert.deepEqual(ids(findBooks(list, { query: "ok" })), ["ok"]);
        assert.deepEqual(findBooks(list, { query: "ok", filter: "unread" }), []);
        assert.equal(findBooks(list, {}).length, 5, "no search, no filter: nothing removed");
        for (const books of [undefined, null, "books", {}]) assert.deepEqual(findBooks(books, { query: "x" }), []);
        assert.equal(matchesSearch(null, ["x"]), false);
        assert.equal(matchesFilter(undefined, "read"), false);
    });

    test("a non-text search is an empty search", () => {
        for (const query of [undefined, null, 42, {}]) assert.equal(searchBooks(BOOKS, query).length, BOOKS.length);
    });
});

describe("status filter", () => {
    test("all, read and unread", () => {
        assert.deepEqual(STATUS_FILTERS, ["all", "read", "unread"]);
        assert.deepEqual(ids(findBooks(BOOKS, { filter: "all" })), ids(BOOKS));
        assert.deepEqual(ids(findBooks(BOOKS, { filter: "read" })), ["hobbit", "piranesi", "niño", "strasse"]);
        assert.deepEqual(ids(findBooks(BOOKS, { filter: "unread" })), ["empire", "amelie", "smilla"]);
    });

    test("an unrecognized filter shows every book", () => {
        for (const filter of [undefined, "", "READ", "favorite", 1]) {
            assert.equal(normalizeFilter(filter), "all");
            assert.equal(findBooks(BOOKS, { filter }).length, BOOKS.length);
        }
    });

    test("a book with no recognized status appears only under All", () => {
        const books = frozenCopy([{ id: "odd", title: "Odd", status: "maybe" }, { id: "none", title: "None" }]);
        assert.deepEqual(ids(findBooks(books, { filter: "all" })), ["odd", "none"]);
        assert.deepEqual(findBooks(books, { filter: "read" }), []);
        assert.deepEqual(findBooks(books, { filter: "unread" }), []);
    });
});

describe("search and filter together", () => {
    test("both must pass", () => {
        assert.deepEqual(ids(findBooks(BOOKS, { query: "fantasy", filter: "read" })), ["hobbit"]);
        assert.deepEqual(ids(findBooks(BOOKS, { query: "fantasy", filter: "unread" })), ["empire"]);
        assert.deepEqual(ids(findBooks(BOOKS, { query: "fantasy", filter: "all" })), ["hobbit", "empire"]);
        assert.deepEqual(findBooks(BOOKS, { query: "hobbit", filter: "unread" }), []);
    });

    test("never mutates the books; returns a new array; repeated calls agree", () => {
        const result = findBooks(BOOKS, {});
        assert.notEqual(result, BOOKS);
        for (let i = 0; i < 3; i++) assert.deepEqual(ids(findBooks(BOOKS, { query: "the", filter: "read" })), ["hobbit"]);
    });

    test("an edited book (a new object) is matched by its new text", () => {
        const before = frozenCopy({ id: "b", title: "Old Name", author: "", series: "", genre: "", status: "unread" });
        assert.deepEqual(ids(findBooks([before], { query: "old" })), ["b"]);
        const after = frozenCopy({ ...before, title: "New Name" });
        assert.deepEqual(findBooks([after], { query: "old" }), []);
        assert.deepEqual(ids(findBooks([after], { query: "new" })), ["b"]);
    });

    test("typing a search one letter at a time narrows the list consistently", () => {
        const word = "sanderson";
        let previous = BOOKS.length;
        for (let i = 1; i <= word.length; i++) {
            const found = searchBooks(BOOKS, word.slice(0, i));
            assert.ok(found.length <= previous, `"${word.slice(0, i)}" does not widen the list`);
            previous = found.length;
        }
        assert.deepEqual(ids(searchBooks(BOOKS, word)), ["empire"]);
        assert.deepEqual(ids(searchBooks(BOOKS, `${word} `)), ["empire"], "a trailing space changes nothing");
    });
});
