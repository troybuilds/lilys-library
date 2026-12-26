import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    emptyLibrary,
    addBook,
    editBook,
    setFavorite,
    deleteBook,
    importBooks,
    syncIneligible,
    reconcileHearts,
    rebuildHearts,
    knownIds,
    heartsDiffer
} from "../js/library.js";
import { createHeartsRecord, heartCount, markIneligible } from "../js/hearts.js";
import { migrateLegacy } from "../js/legacy.js";
import { NOW, TODAY, counterIds, fixture, frozenCopy } from "./helpers.js";

const ctx = (prefix = "id") => ({ now: NOW, today: TODAY, generateId: counterIds(prefix) });
const empty = () => ({ library: emptyLibrary(), hearts: createHeartsRecord() });
const READ = { title: "Piranesi", author: "Susanna Clarke", status: "read", rating: 5 };
const UNREAD = { title: "Holes", author: "Louis Sachar", status: "unread" };

/** Applies operations in sequence, like a series of successful saves. */
function run(state, ...ops) {
    let s = state;
    const c = ctx();
    const results = [];
    for (const op of ops) {
        const r = op(s, c);
        results.push(r);
        if (r.changed) s = { library: r.library, hearts: r.hearts };
    }
    return { state: s, results };
}

function assertInvariant(state) {
    for (const book of state.library.books) {
        if (book.status !== "read") continue;
        const accounted = book.id in state.hearts.awarded || book.id in state.hearts.ineligible;
        assert.ok(accounted, `Read book ${book.id} is neither awarded nor ineligible`);
    }
}

describe("addBook", () => {
    test("a book created as Read earns one heart; Unread earns none", () => {
        const { state, results } = run(empty(), addBook(READ), addBook(UNREAD));
        assert.deepEqual(results.map((r) => r.awarded), [["id-1"], []]);
        assert.equal(heartCount(state.hearts), 1);
        assertInvariant(state);
    });

    test("validation errors are returned, nothing changes", () => {
        const r = addBook({ ...READ, rating: "" })(empty(), ctx());
        assert.ok(r.errors.rating);
        assert.equal(r.changed, undefined);
    });

    test("never reuses an ID still remembered by the Heart Jar (a deleted book)", () => {
        const state = { library: emptyLibrary(), hearts: { version: 1, awarded: { "id-1": NOW.toISOString() }, ineligible: { "id-2": "legacy-read" } } };
        const r = addBook(READ)(state, ctx());
        assert.equal(r.bookId, "id-3");
    });

    test("does not mutate the state it is given", () => {
        const state = frozenCopy(empty());
        addBook(READ)(state, ctx());
        assert.deepEqual(state, empty());
    });
});

describe("editBook", () => {
    const withUnread = () => run(empty(), addBook(UNREAD)).state;

    test("requires the updatedAt of the version being edited", () => {
        assert.throws(() => editBook("id-1", { favorite: true }), TypeError);
    });

    test("finishing a book earns one heart; re-reading earns nothing", () => {
        const s0 = withUnread();
        const book = s0.library.books[0];
        const later = { ...ctx(), now: new Date(NOW.getTime() + 1000) };
        const r1 = editBook(book.id, { status: "read", rating: 4 }, book.updatedAt)(s0, later);
        assert.deepEqual(r1.awarded, [book.id]);
        const s1 = { library: r1.library, hearts: r1.hearts };
        const b1 = s1.library.books[0];
        const r2 = editBook(b1.id, { status: "unread" }, b1.updatedAt)(s1, { ...later, now: new Date(NOW.getTime() + 2000) });
        const s2 = { library: r2.library, hearts: r2.hearts };
        const b2 = s2.library.books[0];
        const r3 = editBook(b2.id, { status: "read" }, b2.updatedAt)(s2, { ...later, now: new Date(NOW.getTime() + 3000) });
        assert.deepEqual(r3.awarded, []);
        assert.equal(heartCount(r3.hearts), 1);
    });

    test("conflict when the book changed since the form was opened (D6)", () => {
        const s0 = withUnread();
        const r = editBook("id-1", { title: "X" }, "2020-01-01T00:00:00.000Z")(s0, ctx());
        assert.equal(r.conflict.code, "changed-elsewhere");
        assert.equal(r.conflict.current.title, "Holes");
    });

    test("conflict when the book was deleted elsewhere", () => {
        const r = editBook("missing", { title: "X" }, NOW.toISOString())(empty(), ctx());
        assert.deepEqual(r.conflict, { code: "deleted-elsewhere", id: "missing" });
    });
});

describe("setFavorite / deleteBook", () => {
    test("setFavorite sets rather than toggles, so re-applying is harmless", () => {
        const s0 = run(empty(), addBook(UNREAD)).state;
        const c = { ...ctx(), now: new Date(NOW.getTime() + 1000) };
        const r1 = setFavorite("id-1", true)(s0, c);
        const r2 = setFavorite("id-1", true)({ library: r1.library, hearts: r1.hearts }, c);
        assert.equal(r1.changed, true);
        assert.equal(r2.changed, false);
    });

    test("an old unrated Read book can be favorited", () => {
        const migrated = migrateLegacy(JSON.stringify([{ title: "Old", author: "A", read: "read" }]), { now: NOW, generateId: counterIds("m") });
        const state = { library: { ...migrated.library, heartIneligible: migrated.hearts.ineligible }, hearts: migrated.hearts };
        const r = setFavorite("m-1", true)(state, ctx());
        assert.equal(r.changed, true);
        assert.equal(r.library.books[0].favorite, true);
    });

    test("favoriting or deleting a book that is gone does nothing", () => {
        assert.equal(setFavorite("nope", true)(empty(), ctx()).changed, false);
        assert.equal(deleteBook("nope")(empty(), ctx()).changed, false);
    });

    test("deleting a book never removes its heart", () => {
        const { state } = run(empty(), addBook(READ), deleteBook("id-1"));
        assert.equal(state.library.books.length, 0);
        assert.equal(heartCount(state.hearts), 1);
    });
});

describe("importBooks", () => {
    const backup = {
        books: [
            { id: "b-read-awarded", title: "A", author: "x", status: "read", rating: 4 },
            { id: "b-read-plain", title: "B", author: "x", status: "read", rating: 3 },
            { id: "b-reread", title: "C", author: "x", status: "unread", lastRead: "2026-01-02" },
            { id: "b-unread", title: "D", author: "x", status: "unread" },
            42
        ],
        hearts: { version: 1, awarded: { "b-read-awarded": "2026-11-01T10:00:00.000Z", "not-in-import": "2026-11-01T10:00:00.000Z" }, ineligible: {} }
    };

    test("Read books without a valid award in the backup are marked ineligible in BOTH places", () => {
        const r = importBooks(backup)(empty(), ctx());
        assert.equal(r.changed, true);
        assert.deepEqual(r.report.markedIneligible.sort(), ["b-read-plain", "b-reread"]);
        assert.deepEqual(r.library.heartIneligible, { "b-read-plain": "imported-read", "b-reread": "imported-read" });
        assert.equal(r.hearts.ineligible["b-read-plain"], "imported-read");
        assertInvariant(r);
    });

    test("a valid award for that exact book is carried once; others are ignored", () => {
        const r = importBooks(backup)(empty(), ctx());
        assert.deepEqual(r.report.carriedAwards, ["b-read-awarded"]);
        assert.equal(heartCount(r.hearts), 1, "the award for a book not in the import is not added");
        assert.deepEqual(r.awarded, [], "importing never counts as earning a new heart");
    });

    test("never-read Unread books stay eligible; malformed entries are kept", () => {
        const r = importBooks(backup)(empty(), ctx());
        assert.equal("b-unread" in r.hearts.ineligible, false);
        assert.deepEqual(r.library.unrecognized, [42]);
    });

    test("importing the same backup twice adds nothing and never duplicates a heart", () => {
        const first = importBooks(backup)(empty(), ctx());
        const s1 = { library: first.library, hearts: first.hearts };
        const second = importBooks({ ...backup, books: backup.books.slice(0, 4) })(s1, ctx());
        assert.equal(second.changed, false);
        assert.equal(second.report.skippedExisting.length, 4);
        assert.equal(heartCount(first.hearts), 1);
    });

    test("a deleted book comes back with its ID, and its heart still counts once", () => {
        const { state } = run(empty(), addBook(READ), deleteBook("id-1"));
        const exported = { books: [{ ...READ, id: "id-1" }], hearts: state.hearts };
        const r = importBooks(exported)(state, ctx());
        assert.equal(r.library.books[0].id, "id-1");
        assert.equal(heartCount(r.hearts), 1);
    });

    test("imported books with clashing or invalid IDs get fresh IDs that avoid every known ID", () => {
        const { state } = run(empty(), addBook(UNREAD));
        const r = importBooks({ books: [{ title: "No id", author: "x" }, { id: "bad id", title: "Bad", author: "x" }] })(state, ctx());
        const ids = r.library.books.map((b) => b.id);
        assert.equal(new Set(ids).size, ids.length);
    });

    test("rejects data that is not a library", () => {
        assert.deepEqual(importBooks({ books: { nope: 1 } })(empty(), ctx()).errors, { import: "unrecognized-shape" });
    });
});

describe("Heart Jar bookkeeping", () => {
    test("reconcileHearts awards a Read book that has no award and no mark", () => {
        const book = { id: "lost", status: "read" };
        const state = { library: { ...emptyLibrary(), books: [book] }, hearts: createHeartsRecord() };
        const r = reconcileHearts(state, NOW);
        assert.deepEqual(r.awarded, ["lost"]);
        assert.deepEqual(reconcileHearts({ ...state, hearts: r.hearts }, NOW).awarded, [], "never twice");
    });

    test("reconcileHearts never awards a book marked in the library, even if the Heart Jar lost the mark", () => {
        const book = { id: "imported", status: "read" };
        const state = { library: { ...emptyLibrary(), books: [book], heartIneligible: { imported: "imported-read" } }, hearts: createHeartsRecord() };
        assert.deepEqual(reconcileHearts(state, NOW).awarded, []);
        assert.equal(syncIneligible(state).ineligible.imported, "imported-read");
    });

    test("rebuildHearts marks every Read or previously-read book; count is zero", () => {
        const library = {
            ...emptyLibrary(),
            books: [
                { id: "r", status: "read", lastRead: "" },
                { id: "p", status: "unread", lastRead: "2026-01-01" },
                { id: "u", status: "unread", lastRead: "" }
            ],
            heartIneligible: { gone: "imported-read" }
        };
        const record = rebuildHearts(library);
        assert.deepEqual(record.ineligible, { gone: "imported-read", r: "hearts-rebuilt", p: "hearts-rebuilt" });
        assert.equal(heartCount(record), 0);
    });

    test("knownIds / heartsDiffer", () => {
        const state = { library: { ...emptyLibrary(), books: [{ id: "a" }], heartIneligible: { c: "imported-read" } }, hearts: { version: 1, awarded: { b: NOW.toISOString() }, ineligible: {} } };
        assert.deepEqual([...knownIds(state)].sort(), ["a", "b", "c"]);
        assert.equal(heartsDiffer(createHeartsRecord(), markIneligible(createHeartsRecord(), ["x"])), true);
        assert.equal(heartsDiffer(createHeartsRecord(), { ...createHeartsRecord(), tx: { id: "t", awarded: [], at: NOW.toISOString() } }), false);
    });
});

describe("invariant under random operation sequences", () => {
    test("every Read book stays awarded or ineligible, and hearts never decrease", () => {
        let seed = 12345;
        const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
        const migrated = migrateLegacy(JSON.stringify(fixture("mixed-history.json").data), { now: NOW, generateId: counterIds("m") });
        let state = { library: { ...migrated.library, heartIneligible: { ...migrated.hearts.ineligible } }, hearts: migrated.hearts };
        let t = NOW.getTime();
        const generateId = counterIds("r");
        let previousCount = 0;
        for (let i = 0; i < 400; i++) {
            const c = { now: new Date((t += 1000)), today: TODAY, generateId };
            const books = state.library.books;
            const pick = books[Math.floor(random() * books.length)];
            const choice = random();
            let op;
            if (choice < 0.25 || !pick) op = addBook(random() < 0.5 ? READ : UNREAD);
            else if (choice < 0.55) op = editBook(pick.id, random() < 0.5 ? { status: "read", rating: 3 } : { status: "unread" }, pick.updatedAt);
            else if (choice < 0.7) op = setFavorite(pick.id, random() < 0.5);
            else if (choice < 0.8) op = deleteBook(pick.id);
            else op = importBooks({ books: [{ title: `Imp ${i}`, author: "x", status: random() < 0.5 ? "read" : "unread", rating: 2 }] });
            const r = op(state, c);
            if (r.changed) state = { library: r.library, hearts: r.hearts };
            assertInvariant(state);
            const count = heartCount(state.hearts);
            assert.ok(count >= previousCount, "hearts never decrease");
            previousCount = count;
        }
    });
});

describe("importBooks: awards and marks travel with the exact book ID (review fixes)", () => {
    const AWARD_AT = "2026-11-01T10:00:00.000Z";

    test("an Unread book with a permanent award in the backup keeps its heart", () => {
        const r = importBooks({
            books: [{ id: "u-awarded", title: "Unfinished now", author: "x", status: "unread" }],
            hearts: { version: 1, awarded: { "u-awarded": AWARD_AT }, ineligible: {} }
        })(empty(), ctx());
        assert.deepEqual(r.report.carriedAwards, ["u-awarded"]);
        assert.equal(r.hearts.awarded["u-awarded"], AWARD_AT, "original award time kept");
        assert.equal(heartCount(r.hearts), 1);
        // Marking it Read again earns nothing.
        const s = { library: r.library, hearts: r.hearts };
        const book = r.library.books[0];
        const again = editBook("u-awarded", { status: "read", rating: 4 }, book.updatedAt)(s, ctx());
        assert.deepEqual(again.awarded, []);
        assert.equal(heartCount(again.hearts), 1);
    });

    test("an Unread book marked ineligible in the backup Heart Jar keeps that mark and reason, in both places", () => {
        const r = importBooks({
            books: [{ id: "u-marked", title: "Reread later", author: "x", status: "unread" }],
            hearts: { version: 1, awarded: {}, ineligible: { "u-marked": "legacy-previously-read" } }
        })(empty(), ctx());
        assert.equal(r.hearts.ineligible["u-marked"], "legacy-previously-read");
        assert.equal(r.library.heartIneligible["u-marked"], "legacy-previously-read");
        const s = { library: r.library, hearts: r.hearts };
        const finish = editBook("u-marked", { status: "read", rating: 5 }, r.library.books[0].updatedAt)(s, ctx());
        assert.deepEqual(finish.awarded, [], "finishing it later earns nothing");
        assert.equal(heartCount(finish.hearts), 0);
    });

    test("the backup library's own heartIneligible marks are preserved", () => {
        const envelope = {
            schemaVersion: 2,
            books: [
                { id: "u-lib", title: "A", author: "x", status: "unread" },
                { id: "r-lib", title: "B", author: "x", status: "read", rating: 3 }
            ],
            unrecognized: [],
            heartIneligible: { "u-lib": "hearts-rebuilt", "r-lib": "legacy-read" }
        };
        const r = importBooks({ books: envelope })(empty(), ctx());
        assert.deepEqual(r.library.heartIneligible, { "u-lib": "hearts-rebuilt", "r-lib": "legacy-read" }, "original reasons, not imported-read");
        assert.equal(r.hearts.ineligible["u-lib"], "hearts-rebuilt");
        assert.equal(heartCount(r.hearts), 0);
        const after = reconcileHearts({ library: r.library, hearts: createHeartsRecord() }, NOW);
        assert.deepEqual(after.awarded, [], "even with a lost Heart Jar nothing is awarded");
    });

    test("an award beats an ineligibility mark for the same ID (one heart, no mark)", () => {
        const r = importBooks({
            books: { schemaVersion: 2, books: [{ id: "both", title: "A", author: "x", status: "read", rating: 4 }], unrecognized: [], heartIneligible: { both: "legacy-read" } },
            hearts: { version: 1, awarded: { both: AWARD_AT }, ineligible: {} }
        })(empty(), ctx());
        assert.equal(heartCount(r.hearts), 1);
        assert.equal("both" in r.hearts.ineligible, false);
        assert.equal("both" in r.library.heartIneligible, false);
    });

    test("an existing library mark is never replaced by an imported one", () => {
        const start = { library: { ...emptyLibrary(), heartIneligible: { gone: "legacy-read" } }, hearts: markIneligible(createHeartsRecord(), { gone: "legacy-read" }) };
        const r = importBooks({ books: [{ id: "gone", title: "Back", author: "x", status: "unread" }], hearts: { version: 1, awarded: {}, ineligible: { gone: "imported-read" } } })(start, ctx());
        assert.equal(r.library.heartIneligible.gone, "legacy-read");
        assert.equal(r.hearts.ineligible.gone, "legacy-read");
    });
});
