// Phase 2 review fixes: transaction safety, journal completeness, newer-version
// protection, memory-only sessions, write-blocked storage, and load-time
// writes under the lease fallback.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook, editBook, importBooks } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, quotaError, securityError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const LEASE_FAST = { settleMs: 0, retryDelayMs: 0, retries: 2 };

function rawOf(storage) {
    return { books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) };
}

const keysWithPrefix = (storage, prefix) => [...storage.map.keys()].filter((k) => k.startsWith(prefix));

async function readyStorage(data = {}) {
    const storage = new MemoryStorage({ data });
    const store = makeStore(storage);
    await store.load();
    storage.clearLog();
    return { storage, store };
}

/** Makes the next commit's books write AND its Heart Jar rollback fail. */
async function commitIncomplete(storage, store, operation) {
    let heartsWrites = 0;
    storage.onSet = ({ key }) => {
        if (key === KEYS.BOOKS) return quotaError();
        if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError(); // the rollback
        return undefined;
    };
    const result = await store.commit(operation);
    storage.onSet = undefined;
    assert.equal(result.incomplete, true, "precondition: the save is incomplete");
    return result;
}

/** An operation that records whether it was ever applied. */
function spyOperation(inner) {
    const spy = (state, ctx) => {
        spy.calls += 1;
        return inner(state, ctx);
    };
    spy.calls = 0;
    return spy;
}

/** Runs `action(storage)` the first time the Heart Jar is read (i.e. inside load's lock). */
function onFirstHeartsRead(storage, action) {
    let done = false;
    storage.onGet = ({ key }) => {
        if (key === KEYS.HEARTS && !done) {
            done = true;
            action(storage);
        }
        return undefined;
    };
}

const stealLease = (storage) =>
    storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "tab-x", token: "someone-else", expires: Date.parse("2030-01-01") }));

/** A migrated library whose stored envelope needs an automatic repair (duplicate ID). */
async function repairableStorage() {
    const { storage } = await readyStorage({ books: mixedRaw });
    const envelope = read(storage, KEYS.BOOKS);
    envelope.books[1].id = envelope.books[0].id;
    storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));
    storage.clearLog();
    return storage;
}

const IMPORT_AWARD_AT = "2026-11-01T10:00:00.000Z";
const mixedImport = {
    books: {
        schemaVersion: 2,
        books: [
            { id: "imp-awarded", title: "Carried", author: "x", status: "read", rating: 5 },
            { id: "imp-read", title: "Plain read", author: "x", status: "read", rating: 3 },
            { id: "imp-unread", title: "Never read", author: "x", status: "unread" },
            { id: "imp-marked", title: "Marked", author: "x", status: "unread" },
            42,
            42
        ],
        unrecognized: [],
        heartIneligible: { "imp-marked": "legacy-previously-read" }
    },
    hearts: { version: 1, awarded: { "imp-awarded": IMPORT_AWARD_AT }, ineligible: {} }
};

describe("1. an unresolved Heart Jar save blocks every other save", () => {
    test("the tab whose save was incomplete stops saving until reloaded", async () => {
        const { storage, store } = await readyStorage();
        await commitIncomplete(storage, store, addBook(READ_BOOK));
        const s = store.getState();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "reload-required" && n.reason === "incomplete-save"));
        const before = rawOf(storage);
        const spy = spyOperation(addBook(UNREAD_BOOK));
        assert.equal((await store.commit(spy)).error, "read-only");
        assert.equal(spy.calls, 0);
        assert.deepEqual(rawOf(storage), before);
    });

    for (const mode of ["web-locks", "lease"]) {
        test(`another tab (${mode}) detects the mismatch before applying anything, then recovers by reloading`, async () => {
            const storage = new MemoryStorage();
            const locks = mode === "lease" ? null : new FakeLockManager();
            const a = makeStore(storage, { tabId: "tab-a", locks });
            const b = makeStore(storage, { tabId: "tab-b", locks, lease: LEASE_FAST });
            await a.load();
            await b.load();
            const failed = await commitIncomplete(storage, a, addBook(READ_BOOK));
            const before = rawOf(storage);

            const spy = spyOperation(addBook({ ...UNREAD_BOOK, title: "From B" }));
            const rb = await b.commit(spy);
            assert.equal(rb.error, "reload-required");
            assert.equal(rb.detail.code, "unresolved-save");
            assert.equal(spy.calls, 0, "the operation was never applied");
            assert.deepEqual(rawOf(storage), before, "nothing overwritten before recovery");
            assert.equal(b.getState().status, "read-only");

            const reloaded = await b.refresh();
            assert.equal(reloaded.status, "ready");
            const notice = reloaded.notices.find((n) => n.code === "incomplete-save");
            assert.deepEqual([notice.resolved, notice.restored], [true, failed.awarded]);
            assert.equal((await b.commit(addBook({ ...UNREAD_BOOK, title: "From B" }))).ok, true);
            assert.equal(b.getState().heartCount, 1);
            assert.equal(b.getState().library.books.length, 2);
        });
    }

    test("if writing the recovered library fails, the store stays read-only and nothing is lost", async () => {
        const { storage, store } = await readyStorage();
        await commitIncomplete(storage, store, addBook(READ_BOOK));
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const reloaded = makeStore(storage);
        const s = await reloaded.load();
        assert.equal(s.status, "read-only");
        const notice = s.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual([notice.resolved, notice.error], [false, "quota"]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(s.heartCount, 1, "the kept heart is still shown");
        assert.equal((await reloaded.commit(addBook(UNREAD_BOOK))).error, "read-only");
        assert.equal(reloaded.recoveryDownload().text, before.hearts, "the journal can be downloaded");

        storage.onSet = undefined;
        const healed = await makeStore(storage).load();
        assert.equal(healed.status, "ready");
        assert.equal(healed.notices.find((n) => n.code === "incomplete-save").resolved, true);
        assert.equal(healed.library.books.length, 1);
        assert.equal(healed.heartCount, 1);
    });

    test("a journal entry that cannot be restored keeps the store read-only; nothing is written", async () => {
        const { storage } = await readyStorage();
        const hearts = read(storage, KEYS.HEARTS);
        hearts.tx = { id: "tx-broken", awarded: [], at: "2026-12-20T18:00:00.000Z", books: [{ book: { id: "bad id", title: "?" }, created: true }] };
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        const before = rawOf(storage);
        storage.clearLog();
        const s = await makeStore(storage).load();
        assert.equal(s.status, "read-only");
        const notice = s.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual([notice.resolved, notice.error], [false, "unrestorable"]);
        assert.deepEqual(rawOf(storage), before);
        assert.deepEqual(storage.writtenKeys(), []);
    });
});

describe("2. the journal holds everything a Heart Jar save adds", () => {
    test("import carrying an award and marks: books write and rollback fail; reload restores all of it", async () => {
        const { storage, store } = await readyStorage();
        const r = await commitIncomplete(storage, store, importBooks(mixedImport));
        const tx = read(storage, KEYS.HEARTS).tx;
        assert.deepEqual(tx.books.map((e) => [e.book.id, e.created]), [
            ["imp-awarded", true], ["imp-read", true], ["imp-unread", true], ["imp-marked", true]
        ], "every new book, not only awarded ones");
        assert.deepEqual(tx.heartIneligible, { "imp-read": "imported-read", "imp-marked": "legacy-previously-read" });
        assert.deepEqual(tx.unrecognized, [42, 42]);
        assert.deepEqual(r.awarded, [], "importing never counts as earning a heart");

        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.deepEqual(s.library.books.map((b) => b.id), ["imp-awarded", "imp-read", "imp-unread", "imp-marked"]);
        assert.deepEqual(s.library.heartIneligible, { "imp-read": "imported-read", "imp-marked": "legacy-previously-read" });
        assert.deepEqual(s.library.unrecognized, [42, 42], "identical malformed entries are all kept");
        assert.equal(s.heartCount, 1, "only the carried award");
        assert.equal(s.hearts.awarded["imp-awarded"], IMPORT_AWARD_AT);
        assert.equal(s.notices.find((n) => n.code === "incomplete-save").restored.length, 4);
        assert.equal(s.notices.some((n) => n.code === "hearts-recovered"), false, "no retroactive hearts");

        const again = await makeStore(storage).load();
        assert.deepEqual(again.notices, [], "reported once");
        assert.equal(again.heartCount, 1);
        assert.deepEqual(again.library.unrecognized, [42, 42], "not restored twice");
    });

    test("import that changes the Heart Jar only through marks: restored books stay ineligible", async () => {
        const { storage, store } = await readyStorage();
        await commitIncomplete(storage, store, importBooks({
            books: [{ id: "only-unread", title: "U", author: "x", status: "unread" }],
            hearts: { version: 1, awarded: {}, ineligible: { "only-unread": "legacy-previously-read" } }
        }));
        const reloaded = makeStore(storage);
        const s = await reloaded.load();
        assert.deepEqual(s.library.books.map((b) => b.id), ["only-unread"]);
        assert.equal(s.library.heartIneligible["only-unread"], "legacy-previously-read");
        const finish = await reloaded.commit(editBook("only-unread", { status: "read", rating: 4 }, s.library.books[0].updatedAt));
        assert.equal(finish.ok, true);
        assert.deepEqual(finish.awarded, []);
        assert.equal(reloaded.getState().heartCount, 0);
    });

    test("import whose books write fails but rollback succeeds: nothing changes at all", async () => {
        const { storage, store } = await readyStorage();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const r = await store.commit(importBooks(mixedImport));
        assert.deepEqual([r.ok, r.stage, r.incomplete], [false, "books", undefined]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().status, "ready");
        storage.onSet = undefined;
        assert.equal((await store.commit(importBooks(mixedImport))).ok, true);
        assert.equal(store.getState().heartCount, 1);
    });

    test("an unread book added together with a heart-changing save is journaled too", async () => {
        // Adding an Unread book changes no hearts (no journal needed); importing
        // one beside a carried award does, and it must not be lost.
        const { storage, store } = await readyStorage();
        await commitIncomplete(storage, store, importBooks({
            books: [{ id: "a1", title: "A", author: "x", status: "read", rating: 4 }, { id: "u1", title: "U", author: "x", status: "unread" }],
            hearts: { version: 1, awarded: { a1: IMPORT_AWARD_AT }, ineligible: {} }
        }));
        const s = await makeStore(storage).load();
        assert.deepEqual(s.library.books.map((b) => b.id), ["a1", "u1"]);
    });
});

describe("3. a newer Heart Jar protects the books too", () => {
    test("repairable books + newer Heart Jar: no repair, no snapshot, nothing written", async () => {
        const storage = await repairableStorage();
        storage.map.set(KEYS.HEARTS, JSON.stringify({ version: 2, awarded: {}, ineligible: {} }));
        const before = rawOf(storage);
        const s = await makeStore(storage).load();
        assert.equal(s.status, "newer-version");
        assert.deepEqual(rawOf(storage), before);
        assert.deepEqual(storage.writtenKeys(), []);
        assert.deepEqual(keysWithPrefix(storage, "lilysLibrary.backup.preRepair."), []);
    });

    test("damaged books + newer Heart Jar: newer-version, nothing written", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged", [KEYS.HEARTS]: JSON.stringify({ version: 9 }) } });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "newer-version");
        assert.deepEqual(storage.writtenKeys(), []);
    });

    test("v1 data waiting to migrate + newer Heart Jar: nothing migrated or written", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.HEARTS]: JSON.stringify({ version: 2 }) } });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "newer-version");
        assert.deepEqual(storage.writtenKeys(), []);
        assertLegacyUntouched(storage, mixedRaw);
    });
});

describe("4. a memory-only session survives load() and refresh()", () => {
    test("add books, refresh, load: the session and its books are still there", async () => {
        const store = makeStore(null);
        await store.load();
        store.startMemorySession();
        await store.commit(addBook(READ_BOOK));
        await store.commit(addBook(UNREAD_BOOK));
        for (const reload of [store.refresh, store.load]) {
            const s = await reload();
            assert.equal(s.mode, "memory");
            assert.equal(s.status, "ready");
            assert.deepEqual(s.library.books.map((b) => b.title), ["Piranesi", "Project Hail Mary"]);
            assert.equal(s.heartCount, 1);
            assert.ok(s.notices.some((n) => n.code === "memory-only"), "still labeled memory-only");
        }
        assert.equal((await store.commit(addBook({ ...UNREAD_BOOK, title: "Third" }))).memoryOnly, true);
    });
});

describe("5. storage that can be read but refuses writes (SecurityError)", () => {
    const blockAllWrites = () => securityError();

    test("first run: unavailable (not read-only, not 'full'), memory session offered", async () => {
        const storage = new MemoryStorage({ onSet: blockAllWrites });
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.ok(s.notices.some((n) => n.code === "storage-write-blocked"));
        assert.equal(s.notices.some((n) => n.code === "storage-may-be-full"), false);
        assert.equal(store.startMemorySession().ok, true);
        assert.equal((await store.commit(addBook(READ_BOOK))).memoryOnly, true);
        assert.equal(storage.map.size, 0, "nothing stored");
    });

    test("existing data: still viewable, and a memory session starts from it", async () => {
        const { storage } = await readyStorage({ books: mixedRaw });
        const before = rawOf(storage);
        storage.onSet = blockAllWrites;
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.equal(s.library.books.length, 17);
        const session = store.startMemorySession();
        assert.equal(session.state.library.books.length, 17);
        assert.equal((await store.commit(addBook(READ_BOOK))).memoryOnly, true);
        assert.equal(store.getState().library.books.length, 18);
        assert.deepEqual(rawOf(storage), before);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("with the lease fallback too (the lease itself cannot be written)", async () => {
        const { storage } = await readyStorage({ books: mixedRaw });
        storage.onSet = blockAllWrites;
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "unavailable");
        assert.equal(s.library.books.length, 17);
    });

    test("v1 data that cannot be backed up because writes are refused: unavailable, data viewable", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw }, onSet: blockAllWrites });
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.equal(s.library.books.length, 17);
        assert.equal(store.recoveryDownload().text, mixedRaw);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("writes refused after loading: the save reports 'unavailable' and the session can switch; 'full' does not", async () => {
        const { storage, store } = await readyStorage();
        storage.onSet = () => quotaError();
        assert.equal((await store.commit(addBook(READ_BOOK))).error, "quota");
        assert.equal(store.getState().status, "ready", "full storage keeps saving enabled");
        assert.equal(store.startMemorySession().error, "storage-is-available");

        storage.onSet = blockAllWrites;
        assert.equal((await store.commit(addBook(READ_BOOK))).error, "unavailable");
        assert.equal(store.getState().status, "unavailable");
        assert.equal(store.startMemorySession().ok, true);
    });
});

describe("7. load-time writes check the lock and the stored data first", () => {
    test("lease lost before a repair: nothing written, 'busy'; a later load repairs", async () => {
        const storage = await repairableStorage();
        const before = rawOf(storage);
        onFirstHeartsRead(storage, stealLease);
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.ok(s.notices.some((n) => n.code === "load-interrupted"));
        assert.deepEqual(rawOf(storage), before);
        assert.deepEqual(keysWithPrefix(storage, "lilysLibrary.backup.preRepair."), [], "no snapshot either");

        storage.onGet = undefined;
        storage.map.delete(KEYS.LEASE);
        const later = await makeStore(storage, { locks: null, lease: LEASE_FAST, idPrefix: "later" }).load();
        assert.equal(later.status, "ready");
        assert.ok(later.notices.some((n) => n.code === "repaired"));
    });

    test("lease lost before journal recovery: nothing written, still unresolved; a later load resolves it", async () => {
        const { storage, store } = await readyStorage();
        const failed = await commitIncomplete(storage, store, addBook(READ_BOOK));
        const before = rawOf(storage);
        onFirstHeartsRead(storage, stealLease);
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.deepEqual(rawOf(storage), before);
        assert.notEqual(read(storage, KEYS.HEARTS).tx.id, read(storage, KEYS.BOOKS).heartTx, "still unresolved");

        storage.onGet = undefined;
        storage.map.delete(KEYS.LEASE);
        const later = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(later.status, "ready");
        assert.deepEqual(later.notices.find((n) => n.code === "incomplete-save").restored, failed.awarded);
        assert.equal(later.heartCount, 1);
    });

    test("lease lost before a Heart Jar rebuild: nothing written", async () => {
        const { storage } = await readyStorage({ books: mixedRaw });
        storage.map.delete(KEYS.HEARTS);
        const before = rawOf(storage);
        onFirstHeartsRead(storage, stealLease);
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.deepEqual(rawOf(storage), before);
    });

    test("lease lost during a first-run migration: no library written; a later load migrates", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        onFirstHeartsRead(storage, stealLease);
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.deepEqual(rawOf(storage), { books: null, hearts: null });

        storage.onGet = undefined;
        storage.map.delete(KEYS.LEASE);
        const later = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(later.status, "ready");
        assert.equal(later.library.books.length, 17);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("data changed by another writer during load (even with Web Locks): its data is left alone", async () => {
        const storage = await repairableStorage();
        const otherWriter = JSON.stringify({ schemaVersion: 2, revision: 99, books: [], unrecognized: [] });
        onFirstHeartsRead(storage, (s) => s.map.set(KEYS.BOOKS, otherWriter));
        const s = await makeStore(storage).load();
        assert.equal(s.status, "busy");
        assert.equal(storage.getItem(KEYS.BOOKS), otherWriter);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
