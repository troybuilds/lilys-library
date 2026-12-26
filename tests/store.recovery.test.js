import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook, editBook } from "../js/library.js";
import { createIdGenerator } from "../js/ids.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);

async function damagedStore({ legacy = mixedRaw, onSet } = {}) {
    const data = { [KEYS.BOOKS]: "{damaged" };
    if (legacy !== null) data.books = legacy;
    const storage = new MemoryStorage({ data, onSet });
    const store = makeStore(storage);
    const state = await store.load();
    return { storage, store, state };
}

describe("startFresh", () => {
    test("requires explicit confirmation", async () => {
        const { store } = await damagedStore();
        assert.equal((await store.startFresh()).error, "confirmation-required");
    });

    test("writes an empty library and keeps the damaged copy", async () => {
        const { storage, store, state } = await damagedStore();
        const r = await store.startFresh({ confirmed: true });
        assert.equal(r.ok, true);
        assert.equal(r.state.status, "ready");
        assert.deepEqual(read(storage, KEYS.BOOKS).books, []);
        assert.equal(storage.getItem(state.recovery.quarantineKey), "{damaged");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("refuses to overwrite when the damaged copy could not be kept, unless explicitly accepted", async () => {
        const blockCorrupt = ({ key }) => (key.startsWith("lilysLibrary.corrupt.") ? quotaError() : undefined);
        const { storage, store, state } = await damagedStore({ onSet: blockCorrupt });
        assert.equal(state.recovery.quarantineKey, null);
        const refused = await store.startFresh({ confirmed: true });
        assert.equal(refused.error, "damaged-copy-not-saved");
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged");
        assert.equal(store.recoveryDownload().text, "{damaged", "the raw data can be downloaded first");
        const accepted = await store.startFresh({ confirmed: true, overwriteWithoutCopy: true });
        assert.equal(accepted.ok, true);
    });

    test("is only available in recovery", async () => {
        const store = makeStore(new MemoryStorage());
        await store.load();
        assert.equal((await store.startFresh({ confirmed: true })).error, "not-in-recovery");
    });
});

describe("restoreFromLegacy", () => {
    test("rebuilds the library from the untouched v1 data", async () => {
        const { storage, store } = await damagedStore();
        assert.equal((await store.restoreFromLegacy()).error, "confirmation-required");
        const r = await store.restoreFromLegacy({ confirmed: true });
        assert.equal(r.ok, true);
        assert.equal(r.state.library.books.length, 17);
        assert.equal(r.state.heartCount, 0);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("falls back to the legacy backup if `books` is gone", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged", [KEYS.LEGACY_BACKUP]: mixedRaw } });
        const store = makeStore(storage);
        await store.load();
        const r = await store.restoreFromLegacy({ confirmed: true });
        assert.equal(r.state.library.books.length, 17);
    });

    test("refuses to replace a healthy library", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const store = makeStore(storage);
        await store.load();
        assert.equal((await store.restoreFromLegacy({ confirmed: true })).error, "library-is-healthy");
    });
});

describe("backups (D10) and collision-resistant keys", () => {
    test("listBackups shows only our backups; protected ones are not deletable", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.LEGACY_BACKUP]: "[older]", "scholartools.x": "1" } });
        const store = makeStore(storage);
        await store.load();
        const { backups } = store.listBackups();
        assert.equal(backups.length, 2);
        assert.deepEqual(backups.map((b) => b.deletable), [false, true]);
        assert.equal(backups[0].key, KEYS.LEGACY_BACKUP);
    });

    test("deleteBackup refuses protected and foreign keys, and requires confirmation", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.LEGACY_BACKUP]: "[older]", "scholartools.x": "1" } });
        const store = makeStore(storage);
        await store.load();
        for (const key of ["books", KEYS.LEGACY_BACKUP, KEYS.BOOKS, KEYS.HEARTS, KEYS.LEASE, "scholartools.x"]) {
            assert.equal((await store.deleteBackup(key, { confirmed: true })).error, "protected", key);
        }
        const extra = store.listBackups().backups.find((b) => b.deletable).key;
        assert.equal((await store.deleteBackup(extra)).error, "confirmation-required");
        assert.equal((await store.deleteBackup(extra, { confirmed: true })).ok, true);
        assert.equal(storage.getItem(extra), null);
        assert.equal(storage.getItem(KEYS.LEGACY_BACKUP), "[older]");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("never overwrites an existing backup, even with the same timestamp and suffix", async () => {
        // A frozen clock and an ID source that repeats force key collisions.
        const frozen = () => new Date("2026-12-20T18:00:00.000Z");
        const ids = ["dup", "dup", "dup", "fresh", "tx-1", "tx-2", "tx-3", "tx-4", "tx-5"];
        const generateId = createIdGenerator({ crypto: { randomUUID: () => ids.shift() ?? `n-${Math.random().toString(36).slice(2)}` } });
        const collidingKey = "lilysLibrary.backup.legacy.2026-12-20T18:00:00.000Z.dup";
        const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.LEGACY_BACKUP]: "[older]", [collidingKey]: "[precious]" } });
        const store = makeStore(storage, { now: frozen, generateId, tabId: "tab-a" });
        const s = await store.load();
        assert.equal(s.status, "ready");
        assert.equal(storage.getItem(collidingKey), "[precious]", "existing backup untouched");
        assert.equal(storage.getItem("lilysLibrary.backup.legacy.2026-12-20T18:00:00.000Z.fresh"), mixedRaw);
    });

    test("two backups in the same millisecond get different keys", async () => {
        const frozen = () => new Date("2026-12-20T18:00:00.000Z");
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged" } });
        const first = await makeStore(storage, { now: frozen, idPrefix: "p" }).load();
        const second = await makeStore(storage, { now: frozen, idPrefix: "q" }).load();
        assert.notEqual(first.recovery.quarantineKey, second.recovery.quarantineKey);
        assert.equal(storage.getItem(first.recovery.quarantineKey), "{damaged");
        assert.equal(storage.getItem(second.recovery.quarantineKey), "{damaged");
    });
});

describe("downloads", () => {
    test("recovery download is the stored text byte for byte", async () => {
        const { store } = await damagedStore();
        const file = store.recoveryDownload();
        assert.equal(file.text, "{damaged");
        assert.match(file.filename, /^lilys-library-books-2026-12-20T18-00-00-\d{3}Z\.txt$/);
    });

    test("rawDownload works for our keys and `books`, not for anything else", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw, "scholartools.x": "secret" } });
        const store = makeStore(storage);
        await store.load();
        assert.equal(store.rawDownload("books").text, mixedRaw);
        assert.equal(store.rawDownload(KEYS.LEGACY_BACKUP).text, mixedRaw);
        assert.equal(store.rawDownload("scholartools.x"), null);
    });

    test("exportFile contains the full library and Heart Jar", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const store = makeStore(storage);
        await store.load();
        const { bookId } = await store.commit(addBook(UNREAD_BOOK));
        const book = store.getState().library.books.find((b) => b.id === bookId);
        await store.commit(editBook(bookId, { status: "read", rating: 3 }, book.updatedAt));
        const data = JSON.parse(store.exportFile().text);
        assert.equal(data.library.books.length, 18);
        assert.equal(Object.keys(data.hearts.awarded).length, 1);
        assert.equal("revision" in data.library, false);
        assert.equal("tx" in data.hearts, false);
        assert.ok(Object.keys(data.library.heartIneligible).length > 0);
    });
});

describe("D5 recovery never duplicates a heart", () => {
    test("incomplete save, reload, re-save: still one heart", async () => {
        const storage = new MemoryStorage();
        const store = makeStore(storage);
        await store.load();
        let failBooks = true;
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS && failBooks) return quotaError();
            if (key === KEYS.HEARTS && failBooks && ++heartsWrites > 1) return quotaError();
            return undefined;
        };
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.incomplete, true);
        failBooks = false;
        const reloaded = makeStore(storage);
        const s = await reloaded.load();
        const notice = s.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual(notice.restored, r.awarded, "the never-saved new book is restored under its ID");
        assert.equal(notice.resolved, true);
        assert.equal(s.heartCount, 1);
        assert.deepEqual(s.library.books.map((b) => b.id), r.awarded);
        assert.equal(s.library.books[0].status, "read");
        // Nothing left to re-add; saving it again earns nothing.
        const again = await reloaded.commit(editBook(r.awarded[0], { status: "read", rating: 4 }, s.library.books[0].updatedAt));
        assert.equal(again.ok, true);
        assert.deepEqual(again.awarded, []);
        assert.equal(reloaded.getState().heartCount, 1);
        assert.deepEqual((await makeStore(storage).load()).notices, [], "reported once");
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
