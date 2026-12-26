// Phase 4 view model: status filter, the Clear control, the result count,
// understandable empty results, and the note for a saved book that the
// search or filter hides. Pure functions over frozen state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { results, searchControls, buildViewModel, ACTIONS, FILTER_LABELS } from "../js/view.js";
import { frozenCopy } from "./helpers.js";

const book = (id, title, status, extra = {}) => ({
    id, title, author: "Author", series: "", genre: "", status, rating: status === "read" ? 4 : null,
    lastRead: null, favorite: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra
});
const BOOKS = [
    book("b-1", "Piranesi", "read", { genre: "Fantasy" }),
    book("b-2", "Dune", "unread", { genre: "Sci-Fi" }),
    book("b-3", "Emma", "read")
];
const snapshot = (books = BOOKS, overrides = {}) => ({
    status: "ready", mode: "persistent", library: { books }, notices: [], recovery: null,
    memorySessionAvailable: false, unfinishedSave: null, heartCount: 0, ...overrides
});
const appState = (extra = {}, snap = snapshot()) => frozenCopy({
    snapshot: snap, query: "", filter: "all", lastSaved: null, editing: null, formErrors: {}, messages: [],
    saving: false, flow: null, backupDownloaded: false, today: "2026-12-20", ...extra
});
const shown = (state) => results(state).cards.map((c) => c.id);

describe("filter and search in the book list", () => {
    test("All / Read / Unread", () => {
        assert.deepEqual(shown(appState()), ["b-1", "b-2", "b-3"]);
        assert.deepEqual(shown(appState({ filter: "read" })), ["b-1", "b-3"]);
        assert.deepEqual(shown(appState({ filter: "unread" })), ["b-2"]);
        assert.deepEqual(shown(appState({ filter: "bogus" })), ["b-1", "b-2", "b-3"], "unknown filter = all");
        assert.deepEqual(shown(appState({ filter: undefined })), ["b-1", "b-2", "b-3"], "Phase 3 state without a filter");
    });

    test("search and filter combine", () => {
        assert.deepEqual(shown(appState({ query: "fantasy", filter: "read" })), ["b-1"]);
        assert.deepEqual(shown(appState({ query: "e", filter: "read" })), ["b-1", "b-3"]);
        assert.deepEqual(shown(appState({ query: "dune", filter: "read" })), []);
    });
});

describe("result count", () => {
    test("the whole library: just the number of books", () => {
        assert.equal(searchControls(appState()).count, "3 books");
        assert.equal(searchControls(appState({}, snapshot([BOOKS[0]]))).count, "1 book");
    });

    test("narrowed: how many of how many", () => {
        assert.equal(searchControls(appState({ filter: "read" })).count, "Showing 2 of 3 books");
        assert.equal(searchControls(appState({ query: "dune" })).count, "Showing 1 of 3 books");
        assert.equal(searchControls(appState({ query: "zzz" })).count, "Showing 0 of 3 books");
        assert.equal(searchControls(appState({ query: "piranesi" }, snapshot([BOOKS[0]]))).count, "Showing 1 of 1 book");
        assert.equal(searchControls(appState({ query: "   " })).count, "3 books", "only spaces = no search");
    });

    test("no count while loading or for an empty library", () => {
        assert.equal(searchControls(appState({}, snapshot([], { status: "loading" }))).count, "");
        assert.equal(searchControls(appState({ query: "x", filter: "read" }, snapshot([]))).count, "");
    });

    test("counts follow the shown data in read-only and memory sessions too", () => {
        assert.equal(searchControls(appState({ filter: "unread" }, snapshot(BOOKS, { status: "read-only" }))).count, "Showing 1 of 3 books");
        assert.equal(searchControls(appState({}, snapshot(BOOKS, { mode: "memory" }))).count, "3 books");
    });
});

describe("controls", () => {
    test("the filter buttons show which filter is on", () => {
        assert.deepEqual(FILTER_LABELS, { all: "All books", read: "Read", unread: "Unread" });
        const pressed = (state) => searchControls(state).filters.filter((f) => f.pressed).map((f) => f.value);
        assert.deepEqual(pressed(appState()), ["all"]);
        assert.deepEqual(pressed(appState({ filter: "unread" })), ["unread"]);
        assert.deepEqual(pressed(appState({ filter: "nonsense" })), ["all"]);
    });

    test("Clear shows only when something is typed", () => {
        assert.equal(searchControls(appState()).showClear, false);
        assert.equal(searchControls(appState({ query: "d" })).showClear, true);
        assert.equal(searchControls(appState({ query: " " })).showClear, true, "spaces can be cleared too");
        assert.equal(searchControls(appState({ filter: "read" })).showClear, false, "a filter alone is not a search");
    });

    test("the view model includes the search controls", () => {
        assert.deepEqual(buildViewModel(appState({ filter: "read" })).search, searchControls(appState({ filter: "read" })));
    });
});

describe("empty results", () => {
    const empty = (state) => {
        const r = results(state);
        return { text: r.empty, actions: r.emptyActions.map((a) => [a.action, a.label]) };
    };
    const CLEAR_SEARCH = [ACTIONS.CLEAR_SEARCH, "Clear search"];
    const CLEAR_FILTER = [ACTIONS.CLEAR_FILTER, "Show all books"];

    test("say what is hiding the books, and offer to undo exactly that", () => {
        assert.deepEqual(empty(appState({ query: "zzz" })), { text: "No books match “zzz”.", actions: [CLEAR_SEARCH] });
        assert.deepEqual(empty(appState({ query: "dune", filter: "read" })), { text: "No read books match “dune”.", actions: [CLEAR_SEARCH, CLEAR_FILTER] });
        assert.deepEqual(empty(appState({ filter: "read" }, snapshot([BOOKS[1]]))), { text: "You haven't marked any books as Read yet.", actions: [CLEAR_FILTER] });
        assert.deepEqual(empty(appState({ filter: "unread" }, snapshot([BOOKS[0]]))), { text: "You have no Unread books right now.", actions: [CLEAR_FILTER] });
    });

    test("the search is quoted as typed, single-spaced", () => {
        assert.equal(results(appState({ query: "  Zzz   Top " })).empty, "No books match “Zzz Top”.");
    });

    test("an empty library says so, whatever the search or filter", () => {
        for (const extra of [{}, { query: "x" }, { filter: "read" }]) {
            assert.deepEqual(empty(appState(extra, snapshot([]))), { text: "Your library is empty.", actions: [] });
        }
    });

    test("no empty message when books are listed; none while loading", () => {
        assert.deepEqual(empty(appState({ query: "dune" })), { text: null, actions: [] });
        assert.deepEqual(empty(appState({}, snapshot([], { status: "loading" }))), { text: null, actions: [] });
    });

    test("user text in the search stays plain data in the message", () => {
        const hostile = `<img src=x onerror="alert(1)">`;
        assert.equal(results(appState({ query: hostile })).empty, `No books match “${hostile}”.`);
    });
});

describe("a saved book hidden by the search or filter", () => {
    test("is pointed out, with buttons that undo the search and filter", () => {
        const note = searchControls(appState({ filter: "unread", lastSaved: { id: "b-1" } })).note;
        assert.equal(note.text, "“Piranesi” is saved, but the current search or filter hides it.");
        assert.deepEqual(note.actions.map((a) => a.action), [ACTIONS.CLEAR_FILTER]);
        const both = searchControls(appState({ query: "dune", filter: "unread", lastSaved: { id: "b-3" } })).note;
        assert.deepEqual(both.actions.map((a) => a.action), [ACTIONS.CLEAR_SEARCH, ACTIONS.CLEAR_FILTER]);
    });

    test("no note when the book is listed, deleted, or nothing was saved", () => {
        assert.equal(searchControls(appState({ filter: "read", lastSaved: { id: "b-1" } })).note, null);
        assert.equal(searchControls(appState({ filter: "unread", lastSaved: { id: "gone" } })).note, null);
        assert.equal(searchControls(appState({ filter: "unread" })).note, null);
    });

    test("when nothing at all is listed, the empty message covers it instead", () => {
        const state = appState({ query: "zzz", lastSaved: { id: "b-1" } });
        assert.equal(searchControls(state).note, null);
        assert.equal(results(state).empty, "No books match “zzz”.");
    });
});
