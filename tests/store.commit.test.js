import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook, editBook, setFavorite, deleteBook, importBooks } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);

async function ready(data = {}) {
    const storage = new MemoryStorage({ data });
    const store = makeStore(storage);
    await store.load();
    storage.clearLog();
    return { storage, store };
}

function rawOf(storage) {
    return { books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) };
}

describe("successful saves", () => {
    test("a Read book: Heart Jar written before books; journal ids match; one heart", async () => {
        const { storage, store } = await ready();
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.ok, true);
        assert.equal(r.awarded.length, 1);
        assert.deepEqual(storage.writtenKeys(), [KEYS.HEARTS, KEYS.BOOKS]);
        const books = read(storage, KEYS.BOOKS);
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(books.revision, 2);
        assert.equal(books.heartTx, hearts.tx.id);
        assert.deepEqual(hearts.tx.awarded, r.awarded);
        assert.equal(store.getState().heartCount, 1);
    });

    test("changes that do not touch hearts write only the books", async () => {
        const { storage, store } = await ready();
        const { bookId } = await store.commit(addBook(UNREAD_BOOK));
        storage.clearLog();
        await store.commit(setFavorite(bookId, true));
        assert.deepEqual(storage.writtenKeys(), [KEYS.BOOKS]);
    });

    test("nothing to do or invalid input: nothing is written", async () => {
        const { storage, store } = await ready();
        assert.equal((await store.commit(deleteBook("missing"))).changed, false);
        const invalid = await store.commit(addBook({ ...READ_BOOK, rating: "" }));
        assert.equal(invalid.error, "invalid");
        assert.ok(invalid.errors.rating);
        assert.deepEqual(storage.writtenKeys(), []);
    });

    test("deleting a book keeps its heart", async () => {
        const { store } = await ready();
        const { bookId } = await store.commit(addBook(READ_BOOK));
        await store.commit(deleteBook(bookId));
        assert.equal(store.getState().library.books.length, 0);
        assert.equal(store.getState().heartCount, 1);
    });

    test("finish, un-finish, finish again: one heart", async () => {
        const { store } = await ready();
        const { bookId } = await store.commit(addBook(UNREAD_BOOK));
        const book = () => store.getState().library.books.find((b) => b.id === bookId);
        assert.deepEqual((await store.commit(editBook(bookId, { status: "read", rating: 4 }, book().updatedAt))).awarded, [bookId]);
        await store.commit(editBook(bookId, { status: "unread" }, book().updatedAt));
        assert.deepEqual((await store.commit(editBook(bookId, { status: "read" }, book().updatedAt))).awarded, []);
        assert.equal(store.getState().heartCount, 1);
    });

    test("migrated Read books never earn a heart when re-saved as Read", async () => {
        const { store } = await ready({ books: mixedRaw });
        const old = store.getState().library.books.find((b) => b.title === "Piranesi");
        const r = await store.commit(editBook(old.id, { status: "read", rating: 5 }, old.updatedAt));
        assert.equal(r.ok, true);
        assert.equal(store.getState().heartCount, 0);
    });
});

describe("interrupted saves (requirements 3 and D5)", () => {
    test("Heart Jar write fails: nothing changes", async () => {
        const { storage, store } = await ready();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.HEARTS ? quotaError() : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.error, r.stage], [false, "quota", "hearts"]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().heartCount, 0);
    });

    test("books write fails: the Heart Jar is rolled back to its exact previous text", async () => {
        const { storage, store } = await ready();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.error, r.stage, r.incomplete], [false, "quota", "books", undefined]);
        assert.deepEqual(rawOf(storage), before);
    });

    test("books write silently ignored: detected by read-back and rolled back", async () => {
        const { storage, store } = await ready();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? "noop" : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.error, "verify-failed");
        assert.deepEqual(rawOf(storage), before);
    });

    test("books write AND rollback fail: heart kept, save reported incomplete, recovered on next load", async () => {
        const { storage, store } = await ready();
        const { bookId } = await store.commit(addBook(UNREAD_BOOK));
        const book = store.getState().library.books[0];
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS) return quotaError();
            if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError(); // the rollback
            return undefined;
        };
        const r = await store.commit(editBook(bookId, { status: "read", rating: 5 }, book.updatedAt));
        assert.deepEqual([r.ok, r.incomplete, r.awarded], [false, true, [bookId]]);
        assert.equal(store.getState().heartCount, 1, "the heart is preserved");
        assert.equal(read(storage, KEYS.BOOKS).books[0].status, "unread", "the book change did not land");

        storage.onSet = undefined;
        const reloaded = await makeStore(storage).load();
        const notice = reloaded.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual(notice.awarded, [bookId]);
        assert.deepEqual(notice.titles, ["Project Hail Mary"]);
        assert.equal(read(storage, KEYS.BOOKS).heartTx, notice.txId, "acknowledged so it is reported once");
        assert.deepEqual((await makeStore(storage).load()).notices, []);

        // Recovery path: mark it Read again. The heart is never duplicated.
        const store2 = makeStore(storage);
        await store2.load();
        const fresh = store2.getState().library.books[0];
        const again = await store2.commit(editBook(bookId, { status: "read", rating: 5 }, fresh.updatedAt));
        assert.equal(again.ok, true);
        assert.deepEqual(again.awarded, []);
        assert.equal(store2.getState().heartCount, 1);
    });

    test("read-back shows another writer's data: conflict, nothing rolled back over it", async () => {
        const { storage, store } = await ready();
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? { store: "{\"other\":true}" } : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.conflict.code, "overlap-detected");
        assert.equal(r.incomplete, true);
        assert.equal(storage.getItem(KEYS.BOOKS), "{\"other\":true}");
    });

    test("a real quota failure does not disable saving: after freeing space it works", async () => {
        const { storage, store } = await ready({ books: mixedRaw });
        storage.quota = storage.usedChars();
        assert.equal((await store.commit(addBook(READ_BOOK))).error, "quota");
        storage.quota = Infinity;
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.ok, true);
        assert.equal(store.getState().heartCount, 1, "the failed attempt left no heart behind");
    });
});

describe("imports through the store", () => {
    test("imported Read books are ineligible, and stay so after the Heart Jar is lost", async () => {
        const { storage, store } = await ready();
        const r = await store.commit(importBooks({ books: [{ title: "Old Fav", author: "A", status: "read", rating: 5 }] }));
        assert.equal(r.ok, true);
        assert.equal(store.getState().heartCount, 0);
        storage.map.delete(KEYS.HEARTS);
        const reloaded = await makeStore(storage).load();
        assert.equal(reloaded.heartCount, 0);
        const imported = reloaded.library.books[0];
        assert.equal(reloaded.hearts.ineligible[imported.id], "imported-read");
    });

    test("an import whose Heart Jar write fails changes nothing", async () => {
        const { storage, store } = await ready();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.HEARTS ? quotaError() : undefined);
        const r = await store.commit(importBooks({ books: [{ title: "X", author: "A", status: "read", rating: 2 }] }));
        assert.equal(r.ok, false);
        assert.deepEqual(rawOf(storage), before);
    });
});

describe("the v1 `books` key", () => {
    test("is never written or removed across a full save cycle", async () => {
        const { storage, store } = await ready({ books: mixedRaw });
        const { bookId } = await store.commit(addBook(READ_BOOK));
        await store.commit(setFavorite(bookId, true));
        await store.commit(deleteBook(bookId));
        assertLegacyUntouched(storage, mixedRaw);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
