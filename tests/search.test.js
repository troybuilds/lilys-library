// The search: the v1 "contains" behavior, extended in Phase 4 (genre, accents,
// several words). The Phase 4 cases are in search.phase4.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { searchBooks, normalizeQuery } from "../js/search.js";
import { frozenCopy } from "./helpers.js";

const books = frozenCopy([
    { id: "a", title: "The Hobbit", author: "J.R.R. Tolkien", series: "Middle-earth", genre: "Fantasy" },
    { id: "b", title: "The Final Empire", author: "Brandon Sanderson", series: "Mistborn Era 1", genre: "Fantasy" },
    { id: "c", title: "Piranesi", author: "Susanna Clarke", series: "", genre: "Mystery" },
    { id: "d", title: "", author: "", series: "", genre: "" }
]);
const ids = (list) => list.map((b) => b.id);

test("matches title, author or series, ignoring case and surrounding spaces", () => {
    assert.deepEqual(ids(searchBooks(books, "hobbit")), ["a"]);
    assert.deepEqual(ids(searchBooks(books, "  SANDERSON ")), ["b"]);
    assert.deepEqual(ids(searchBooks(books, "mistborn")), ["b"]);
    assert.deepEqual(ids(searchBooks(books, "the")), ["a", "b"]);
});

test("genre is searched too (Phase 4; v1 did not search it)", () => {
    assert.deepEqual(ids(searchBooks(books, "mystery")), ["c"]);
});

test("an empty search shows every book, in library order", () => {
    assert.deepEqual(ids(searchBooks(books, "")), ["a", "b", "c", "d"]);
    assert.deepEqual(ids(searchBooks(books, "   ")), ["a", "b", "c", "d"]);
    assert.deepEqual(ids(searchBooks(books, undefined)), ["a", "b", "c", "d"]);
});

test("no match: an empty list; the input is never mutated", () => {
    assert.deepEqual(searchBooks(books, "zzz"), []);
    const result = searchBooks(books, "");
    assert.notEqual(result, books, "a new array");
});

test("special characters are matched literally, not as patterns", () => {
    const odd = frozenCopy([{ id: "x", title: "C++ (2nd ed.) [draft]*", author: "", series: "" }]);
    assert.deepEqual(ids(searchBooks(odd, "(2nd ed.) [draft]*")), ["x"]);
    assert.deepEqual(ids(searchBooks(odd, ".*")), []);
});

test("normalizeQuery", () => {
    assert.equal(normalizeQuery("  Hi "), "hi");
    assert.equal(normalizeQuery(42), "");
});
