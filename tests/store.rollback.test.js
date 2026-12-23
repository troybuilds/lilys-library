// v4 review fix: a Heart Jar rollback never writes an old record back over one
// another tab may have written. Rollback happens only if the lock is still
// held, the Heart Jar holds exactly the record this operation wrote, and the
// library is exactly as expected. Otherwise nothing is written, and either the
// journal is kept for the next load (this save's record still in place) or the
// other writer's record is left alone (this save never landed).

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError, securityError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const LEASE_FAST = { settleMs: 0, retryDelayMs: 0, retries: 2 };
const OTHER_AWARD_AT = "2026-12-20T17:00:00.000Z";

const rawOf = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });
const stealLease = (storage) =>
    storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "tab-x", token: "someone-else", expires: Date.parse("2030-01-01") }));
const failLibraryWrites = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);

/** Runs `action(storage)` once, just before the check for (op, step). */
function at(op, step, action) {
    const hook = {
        fired: false,
        run(info, storage) {
            if (hook.fired || info.op !== op || info.step !== step) return;
            hook.fired = true;
            action(storage);
        }
    };
    return hook;
}

/**
 * A loaded store holding one Unread book, with a settable beforeCheck hook.
 * Returns `previousHearts`, the Heart Jar text before the save under test.
 */
async function readyStore({ lease = false } = {}) {
    const storage = new MemoryStorage();
    let hook = null;
    const options = lease ? { locks: null, lease: LEASE_FAST } : {};
    const store = makeStore(storage, { ...options, hooks: { beforeCheck: (info) => hook?.run(info, storage) } });
    await store.load();
    await store.commit(addBook({ ...UNREAD_BOOK, title: "Already here" }));
    storage.clearLog();
    return { storage, store, options, setHook: (h) => { hook = h; }, previousHearts: storage.getItem(KEYS.HEARTS) };
}

/**
 * The Heart Jar record a racing tab would write: the previous record plus its
 * own award, with a journal holding its own new book.
 */
function otherTabHearts(storage, previousHeartsRaw) {
    const record = JSON.parse(previousHeartsRaw);
    const template = read(storage, KEYS.BOOKS).books[0];
    const book = { ...template, id: "other-book", title: "Other tab's book", status: "read", rating: 4, lastRead: "2026-12-19" };
    record.awarded = { ...record.awarded, "other-book": OTHER_AWARD_AT };
    record.tx = { id: "other-tx", awarded: ["other-book"], at: OTHER_AWARD_AT, books: [{ book, created: true }] };
    return JSON.stringify(record);
}

/** A library record written by a racing tab: the current one plus a book. */
function otherTabLibrary(storage) {
    const envelope = read(storage, KEYS.BOOKS);
    envelope.books.push({ ...envelope.books[0], id: "other-tab-1", title: "From the other tab" });
    envelope.revision += 1;
    storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));
    return storage.getItem(KEYS.BOOKS);
}

describe("persist(): rollback after a failed library write", () => {
    for (const mode of ["web-locks", "lease"]) {
        test(`(${mode}) normal quota failure, lock and records still valid: rolled back exactly, saving continues`, async () => {
            const { storage, store, previousHearts } = await readyStore({ lease: mode === "lease" });
            const before = rawOf(storage);
            storage.onSet = failLibraryWrites;
            const r = await store.commit(addBook(READ_BOOK));
            assert.deepEqual([r.ok, r.error, r.stage, r.incomplete], [false, "quota", "books", undefined]);
            assert.equal(storage.getItem(KEYS.HEARTS), previousHearts, "exact previous text restored");
            assert.deepEqual(rawOf(storage), before);
            assert.equal(store.getState().status, "ready");
            storage.onSet = undefined;
            assert.equal((await store.commit(addBook(READ_BOOK))).ok, true);
            assert.equal(store.getState().heartCount, 1);
        });
    }

    test("another tab rewrote the Heart Jar before the rollback: its record is left untouched", async () => {
        const { storage, store, setHook, previousHearts } = await readyStore({ lease: true });
        const booksBefore = storage.getItem(KEYS.BOOKS);
        let otherHearts;
        const hook = at("commit", "rollback", (s) => {
            otherHearts = otherTabHearts(s, previousHearts);
            s.map.set(KEYS.HEARTS, otherHearts);
        });
        setHook(hook);
        storage.onSet = failLibraryWrites;
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(hook.fired, true);
        assert.deepEqual([r.ok, r.conflict?.code, r.incomplete, r.rollback], [false, "overlap-detected", undefined, "hearts-changed"]);
        assert.equal(storage.getItem(KEYS.HEARTS), otherHearts, "the other tab's newer record is not overwritten");
        assert.equal(storage.getItem(KEYS.BOOKS), booksBefore);
        const s = store.getState();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "reload-required" && n.reason === "changed-during-save"));

        storage.onSet = undefined;
        const after = await makeStore(storage, { idPrefix: "r" }).load();
        assert.equal(after.status, "ready");
        assert.deepEqual(Object.keys(after.hearts.awarded), ["other-book"], "the other tab's heart, once; this failed save added none");
        assert.equal(after.hearts.awarded["other-book"], OTHER_AWARD_AT);
        assert.deepEqual(after.library.books.map((b) => b.title), ["Already here", "Other tab's book"], "the other tab's journal recovered");
    });

    test("lease lost before the rollback: nothing rolled back, journal kept, next load restores the book once", async () => {
        const { storage, store, setHook } = await readyStore({ lease: true });
        setHook(at("commit", "rollback", stealLease));
        storage.onSet = failLibraryWrites;
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.error, r.incomplete, r.rollback], [false, "quota", true, "lock-lost"]);
        assert.equal(read(storage, KEYS.HEARTS).tx.id, r.txId, "this save's journal is still in place");
        assert.equal(store.getState().status, "read-only");

        storage.onSet = undefined;
        storage.map.delete(KEYS.LEASE);
        const after = await makeStore(storage, { locks: null, lease: LEASE_FAST, idPrefix: "r" }).load();
        assert.equal(after.status, "ready");
        assert.deepEqual(after.notices.find((n) => n.code === "incomplete-save").restored, r.awarded);
        assert.deepEqual(after.library.books.map((b) => b.title), ["Already here", "Piranesi"]);
        assert.equal(after.heartCount, 1);
    });

    test("library changed by another tab before the rollback: nothing rolled back; next load merges, one heart", async () => {
        const { storage, store, setHook } = await readyStore();
        let otherBooks;
        setHook(at("commit", "rollback", (s) => { otherBooks = otherTabLibrary(s); }));
        storage.onSet = failLibraryWrites;
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.incomplete, r.rollback], [true, "books-changed"]);
        assert.equal(storage.getItem(KEYS.BOOKS), otherBooks, "the other tab's library is untouched");

        storage.onSet = undefined;
        const after = await makeStore(storage, { idPrefix: "r" }).load();
        assert.deepEqual(after.library.books.map((b) => b.title), ["Already here", "From the other tab", "Piranesi"]);
        assert.equal(after.heartCount, 1);
        assert.deepEqual((await makeStore(storage, { idPrefix: "z" }).load()).notices, [], "reported once");
    });

    test("a rollback that is safe but itself fails keeps the heart and requires recovery (D5, unchanged)", async () => {
        const { storage, store } = await readyStore();
        let heartsWrites = 0;
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : key === KEYS.HEARTS && ++heartsWrites > 1 ? quotaError() : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.incomplete, r.rollback], [true, "quota"]);
        storage.onSet = undefined;
        const after = await makeStore(storage, { idPrefix: "r" }).load();
        assert.equal(after.heartCount, 1);
        assert.equal(after.library.books.length, 2);
    });
});

describe("persist(): Heart Jar write verification fails", () => {
    test("read-back shows another writer's record: it is not overwritten; this save did not land", async () => {
        const { storage, store, previousHearts } = await readyStore();
        const booksBefore = storage.getItem(KEYS.BOOKS);
        const otherHearts = otherTabHearts(storage, previousHearts);
        storage.onSet = ({ key }) => (key === KEYS.HEARTS ? { store: otherHearts } : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.conflict?.code, r.stage, r.incomplete], [false, "overlap-detected", "hearts", undefined]);
        assert.deepEqual(rawOf(storage), { books: booksBefore, hearts: otherHearts });
        assert.equal(store.getState().status, "read-only");

        storage.onSet = undefined;
        const after = await makeStore(storage, { idPrefix: "r" }).load();
        assert.deepEqual(Object.keys(after.hearts.awarded), ["other-book"]);
        assert.equal(after.heartCount, 1);
    });

    test("write silently ignored: nothing to undo, nothing written, saving continues", async () => {
        const { storage, store } = await readyStore();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.HEARTS ? "noop" : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.error, r.stage], [false, "verify-failed", "hearts"]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().status, "ready");
    });
});

describe("writeInitial(): migration and recovery never roll back over another tab", () => {
    function migrationStore({ lease = true } = {}) {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        let hook = null;
        const store = makeStore(storage, {
            ...(lease ? { locks: null, lease: LEASE_FAST } : {}),
            hooks: { beforeCheck: (info) => hook?.run(info, storage) }
        });
        return { storage, store, setHook: (h) => { hook = h; } };
    }

    test("first-run migration loses the lease before the rollback: nothing rolled back; a later load migrates", async () => {
        const { storage, store, setHook } = migrationStore();
        const hook = at("initial", "rollback", stealLease);
        setHook(hook);
        storage.onSet = failLibraryWrites;
        const s = await store.load();
        assert.equal(hook.fired, true);
        assert.equal(s.status, "busy");
        assert.ok(s.notices.some((n) => n.code === "load-interrupted"));
        assert.equal(storage.getItem(KEYS.BOOKS), null);
        const left = read(storage, KEYS.HEARTS);
        assert.deepEqual(left.awarded, {}, "the record left in place adds no heart");

        storage.onSet = undefined;
        storage.map.delete(KEYS.LEASE);
        const later = await makeStore(storage, { locks: null, lease: LEASE_FAST, idPrefix: "l" }).load();
        assert.equal(later.status, "ready");
        assert.equal(later.library.books.length, 17);
        assert.equal(later.heartCount, 0);
        assert.ok(Object.keys(later.hearts.ineligible).length > 0, "migrated Read books stay ineligible");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("another tab rewrites the Heart Jar before the initial rollback: its record is left untouched", async () => {
        const { storage, store, setHook } = migrationStore({ lease: false });
        const otherHearts = JSON.stringify({ version: 1, awarded: { "other-book": OTHER_AWARD_AT }, ineligible: {} });
        setHook(at("initial", "rollback", (s) => s.map.set(KEYS.HEARTS, otherHearts)));
        storage.onSet = failLibraryWrites;
        const s = await store.load();
        assert.equal(s.status, "busy");
        assert.equal(storage.getItem(KEYS.HEARTS), otherHearts);

        storage.onSet = undefined;
        const later = await makeStore(storage, { idPrefix: "l" }).load();
        assert.equal(later.status, "ready");
        assert.equal(later.hearts.awarded["other-book"], OTHER_AWARD_AT, "kept (merged) by the later migration");
        assert.equal(later.heartCount, 1);
    });

    test("initial Heart Jar read-back shows another writer's record: not overwritten", async () => {
        const { storage, store } = migrationStore({ lease: false });
        const otherHearts = JSON.stringify({ version: 1, awarded: { "other-book": OTHER_AWARD_AT }, ineligible: {} });
        storage.onSet = ({ key }) => (key === KEYS.HEARTS ? { store: otherHearts } : undefined);
        const s = await store.load();
        assert.equal(s.status, "busy");
        assert.deepEqual(rawOf(storage), { books: null, hearts: otherHearts });
    });

    test("normal quota failure on the first library write: the Heart Jar write is undone exactly", async () => {
        const storage = new MemoryStorage({ onSet: failLibraryWrites });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "save-failed" && n.stage === "books"));
        assert.deepEqual(rawOf(storage), { books: null, hearts: null }, "rolled back to nothing, as before");
    });

    test("startFresh: ownership lost before the rollback: stays in recovery, the record left adds no heart, retry works", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged" } });
        let hook = null;
        const store = makeStore(storage, { locks: null, lease: LEASE_FAST, hooks: { beforeCheck: (info) => hook?.run(info, storage) } });
        assert.equal((await store.load()).status, "recovery");
        hook = at("initial", "rollback", stealLease);
        storage.onSet = failLibraryWrites;
        const r = await store.startFresh({ confirmed: true });
        assert.deepEqual([r.ok, r.stage, r.detail], [false, "guard", "lock-lost"]);
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged");
        assert.equal(store.getState().status, "recovery");
        assert.deepEqual(read(storage, KEYS.HEARTS).awarded, {});

        storage.onSet = undefined;
        storage.map.delete(KEYS.LEASE);
        assert.equal((await store.startFresh({ confirmed: true })).ok, true);
    });

    test("startFresh: normal quota failure restores the previous Heart Jar text exactly", async () => {
        const previousHearts = JSON.stringify({ version: 1, awarded: { kept: OTHER_AWARD_AT }, ineligible: {} });
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged", [KEYS.HEARTS]: previousHearts } });
        const store = makeStore(storage);
        assert.equal((await store.load()).status, "recovery");
        storage.onSet = failLibraryWrites;
        const r = await store.startFresh({ confirmed: true });
        assert.deepEqual([r.ok, r.stage], [false, "books"]);
        assert.equal(storage.getItem(KEYS.HEARTS), previousHearts);
    });
});

describe("persist(): Heart Jar write lands, its read-back fails, and the rollback fails too (v5 review)", () => {
    /**
     * The Heart Jar write is stored, but reading it back throws once (so
     * verification fails). Then `rollbackWrite` decides what the rollback
     * write does, and `failRollbackRead` makes the rollback's own read fail too.
     */
    function landedButUnverified(storage, { rollbackWrite, failRollbackRead = false } = {}) {
        let heartsWrites = 0;
        let readsToFail = 0;
        storage.onSet = ({ key }) => {
            if (key !== KEYS.HEARTS) return undefined;
            heartsWrites += 1;
            if (heartsWrites === 1) {
                readsToFail = failRollbackRead ? 2 : 1; // the verification read (and the rollback's read)
                return undefined; // this save's record IS stored
            }
            return rollbackWrite?.(); // the rollback write
        };
        storage.onGet = ({ key }) => {
            if (key === KEYS.HEARTS && readsToFail > 0) {
                readsToFail -= 1;
                return new Error("read-back failed");
            }
            return undefined;
        };
        return () => {
            storage.onSet = undefined;
            storage.onGet = undefined;
        };
    }

    const cases = [
        { name: "rollback fails with quota", rollbackWrite: quotaError, rollback: "quota" },
        { name: "rollback fails because storage became unavailable", rollbackWrite: securityError, rollback: "unavailable" },
        { name: "the rollback cannot even read the Heart Jar", failRollbackRead: true, rollback: "failed" }
    ];
    for (const c of cases) {
        test(`${c.name}: read-only, reload required at once; the journal is kept; next load restores the book with one heart`, async () => {
            const { storage, store } = await readyStore();
            const booksBefore = storage.getItem(KEYS.BOOKS);
            const restore = landedButUnverified(storage, c);
            const r = await store.commit(addBook(READ_BOOK));
            restore();
            assert.deepEqual([r.ok, r.stage, r.incomplete, r.rollback], [false, "hearts", true, c.rollback]);
            assert.equal(storage.getItem(KEYS.BOOKS), booksBefore, "library not written");
            assert.equal(read(storage, KEYS.HEARTS).tx.id, r.txId, "this save's journal is kept, not overwritten");
            const s = store.getState();
            assert.equal(s.status, "read-only", "recovery-required, even when storage refused the rollback write");
            assert.ok(s.notices.some((n) => n.code === "reload-required" && n.reason === "incomplete-save"));
            assert.equal((await store.commit(addBook(UNREAD_BOOK))).error, "read-only", "no further saves");

            const after = await makeStore(storage, { idPrefix: "r" }).load();
            assert.equal(after.status, "ready");
            const notice = after.notices.find((n) => n.code === "incomplete-save");
            assert.deepEqual([notice.resolved, notice.restored], [true, r.awarded]);
            assert.deepEqual(after.library.books.map((b) => b.title), ["Already here", "Piranesi"]);
            assert.equal(after.heartCount, 1, "exactly one heart");
            assert.deepEqual((await makeStore(storage, { idPrefix: "z" }).load()).notices, [], "reported once");
        });
    }

    test("storage keeps refusing writes after the refused rollback: reload shows the journaled book, then offers a memory session", async () => {
        const { storage, store } = await readyStore();
        const restore = landedButUnverified(storage, { rollbackWrite: securityError });
        const r = await store.commit(addBook(READ_BOOK));
        restore();
        assert.equal(store.getState().status, "read-only");
        assert.ok(store.getState().notices.some((n) => n.code === "storage-write-blocked"), "the blocked storage is still reported");
        const stored = rawOf(storage);

        storage.onSet = () => securityError(); // writes still refused when reloading
        const reloaded = makeStore(storage, { idPrefix: "r" });
        const s = await reloaded.load();
        assert.equal(s.status, "unavailable");
        assert.deepEqual(s.library.books.map((b) => b.title), ["Already here", "Piranesi"], "the journaled book is shown");
        assert.deepEqual(s.notices.find((n) => n.code === "incomplete-save").pending, r.awarded);
        assert.equal(s.heartCount, 1);
        assert.deepEqual(rawOf(storage), stored, "nothing overwritten");
        const session = reloaded.startMemorySession();
        assert.equal(session.state.library.books.length, 2, "the memory session starts with the journaled book");
        assert.equal(session.state.heartCount, 1);
    });

    test("read-back fails and another tab's record is there by the rollback: left untouched, overlap reported", async () => {
        const { storage, store, setHook, previousHearts } = await readyStore();
        let otherHearts;
        setHook(at("commit", "rollback", (s) => {
            otherHearts = otherTabHearts(s, previousHearts);
            s.map.set(KEYS.HEARTS, otherHearts);
        }));
        const restore = landedButUnverified(storage);
        const r = await store.commit(addBook(READ_BOOK));
        restore();
        assert.deepEqual([r.ok, r.conflict?.code, r.incomplete, r.rollback], [false, "overlap-detected", undefined, "hearts-changed"]);
        assert.equal(storage.getItem(KEYS.HEARTS), otherHearts, "never overwritten");
        assert.equal(store.getState().status, "read-only");
        const after = await makeStore(storage, { idPrefix: "r" }).load();
        assert.deepEqual(Object.keys(after.hearts.awarded), ["other-book"]);
        assert.equal(after.heartCount, 1);
    });

    test("read-back fails but the rollback is safe and succeeds: rolled back exactly, saving continues", async () => {
        const { storage, store, previousHearts } = await readyStore();
        const restore = landedButUnverified(storage);
        const r = await store.commit(addBook(READ_BOOK));
        restore();
        assert.deepEqual([r.ok, r.error, r.stage, r.incomplete], [false, "verify-failed", "hearts", undefined]);
        assert.equal(storage.getItem(KEYS.HEARTS), previousHearts);
        assert.equal(store.getState().status, "ready");
        assert.equal((await store.commit(addBook(READ_BOOK))).ok, true);
        assert.equal(store.getState().heartCount, 1);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
