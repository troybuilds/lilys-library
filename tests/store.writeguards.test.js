// v3 review fixes:
//   1. writeInitial() re-validates the library it is about to replace (start
//      fresh, restore from v1 data, first-run migration).
//   2. Every commit write is preceded by a lock-and-snapshot check; a check
//      failing between the Heart Jar and library writes leaves the journal for
//      the next load to recover.
// The beforeCheck test hook changes storage at an exact point, just before a
// check runs, to simulate another tab (or a newer app version) acting there.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook, importBooks } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const LEASE_FAST = { settleMs: 0, retryDelayMs: 0, retries: 2 };
const NEWER_LIBRARY = JSON.stringify({ schemaVersion: 3, books: [{ id: "future-1", title: "From the future" }] });
const NEWER_HEARTS = JSON.stringify({ version: 2, awarded: { "future-1": "2027-01-01T00:00:00.000Z" } });

const rawOf = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });
const stealLease = (storage) =>
    storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "tab-x", token: "someone-else", expires: Date.parse("2030-01-01") }));

/**
 * Hooks that run `action(storage)` once, the first time the check for
 * (op, step) is about to run. `hook.fired` tells whether it ran.
 */
function at(storage, op, step, action) {
    const hook = {
        fired: false,
        beforeCheck: (info) => {
            if (hook.fired || info.op !== op || info.step !== step) return;
            hook.fired = true;
            action(storage);
        }
    };
    return hook;
}

/** A library record written by "another tab": the current one plus a book. */
function otherTabWrites(storage) {
    const envelope = read(storage, KEYS.BOOKS);
    const template = envelope.books[0];
    envelope.books.push({ ...template, id: "other-tab-1", title: "From the other tab", status: "unread", rating: null, lastRead: "" });
    envelope.revision += 1;
    storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));
    return storage.getItem(KEYS.BOOKS);
}

/** A store in recovery (damaged library) with v1 data available. */
async function recoveryStore(hooks) {
    const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.BOOKS]: "{damaged" } });
    const store = makeStore(storage, { hooks });
    const s = await store.load();
    assert.equal(s.status, "recovery", "precondition");
    storage.clearLog();
    return { storage, store };
}

describe("1. writeInitial re-validates the library it replaces", () => {
    for (const action of ["startFresh", "restoreFromLegacy"]) {
        test(`${action}: a newer-version library appearing just before the write is never overwritten`, async () => {
            const hook = { beforeCheck: null };
            const { storage, store } = await recoveryStore({ beforeCheck: (info) => hook.beforeCheck?.(info) });
            const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, NEWER_LIBRARY));
            hook.beforeCheck = h.beforeCheck;
            const heartsBefore = storage.getItem(KEYS.HEARTS);
            const r = await store[action]({ confirmed: true });
            assert.equal(h.fired, true, "the race was injected");
            assert.deepEqual([r.ok, r.error, r.stage], [false, "newer-version", "source"]);
            assert.equal(storage.getItem(KEYS.BOOKS), NEWER_LIBRARY, "newer library untouched");
            assert.equal(storage.getItem(KEYS.HEARTS), heartsBefore, "Heart Jar untouched");
            assert.ok(!storage.writtenKeys().includes(KEYS.BOOKS) && !storage.writtenKeys().includes(KEYS.HEARTS));
            assert.equal(store.getState().status, "recovery", "still in recovery; a reload shows the newer version");
            assert.equal((await makeStore(storage).load()).status, "newer-version");
            assertLegacyUntouched(storage, mixedRaw);
        });

        test(`${action}: a healthy library from another tab appearing just before the write is never overwritten`, async () => {
            const hook = { beforeCheck: null };
            const { storage, store } = await recoveryStore({ beforeCheck: (info) => hook.beforeCheck?.(info) });
            // Another tab finished its own recovery: a healthy library is stored now.
            const healthy = new MemoryStorage();
            const otherTab = makeStore(healthy, { idPrefix: "h" });
            await otherTab.load();
            assert.equal((await otherTab.commit(addBook(UNREAD_BOOK))).ok, true);
            const healthyRaw = healthy.getItem(KEYS.BOOKS);
            const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, healthyRaw));
            hook.beforeCheck = h.beforeCheck;
            const r = await store[action]({ confirmed: true });
            assert.equal(h.fired, true);
            assert.deepEqual([r.ok, r.error], [false, "state-changed"]);
            assert.equal(storage.getItem(KEYS.BOOKS), healthyRaw);
        });
    }

    test("startFresh: different damaged data appearing just before the write is not replaced (it was never preserved)", async () => {
        const hook = { beforeCheck: null };
        const { storage, store } = await recoveryStore({ beforeCheck: (info) => hook.beforeCheck?.(info) });
        const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, "{other damage"));
        hook.beforeCheck = h.beforeCheck;
        const r = await store.startFresh({ confirmed: true });
        assert.deepEqual([r.ok, r.error], [false, "state-changed"]);
        assert.equal(storage.getItem(KEYS.BOOKS), "{other damage");
    });

    test("restoreFromLegacy: a newer library appearing before the v1 backup step: nothing at all is written", async () => {
        const hook = { beforeCheck: null };
        const { storage, store } = await recoveryStore({ beforeCheck: (info) => hook.beforeCheck?.(info) });
        const h = at(storage, "migrate", "source", (s) => s.map.set(KEYS.BOOKS, NEWER_LIBRARY));
        hook.beforeCheck = h.beforeCheck;
        const r = await store.restoreFromLegacy({ confirmed: true });
        assert.equal(h.fired, true);
        assert.equal(r.error, "newer-version");
        assert.deepEqual(storage.writtenKeys(), [], "no backup, no quarantine, no primary write");
        assert.equal(storage.getItem(KEYS.BOOKS), NEWER_LIBRARY);
    });

    test("restoreFromLegacy: a newer Heart Jar appearing just before the write: refused, nothing primary written", async () => {
        const hook = { beforeCheck: null };
        const { storage, store } = await recoveryStore({ beforeCheck: (info) => hook.beforeCheck?.(info) });
        const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.HEARTS, NEWER_HEARTS));
        hook.beforeCheck = h.beforeCheck;
        const r = await store.restoreFromLegacy({ confirmed: true });
        assert.equal(r.error, "newer-version");
        assert.deepEqual(rawOf(storage), { books: "{damaged", hearts: NEWER_HEARTS });
    });

    describe("first-run migration", () => {
        test("v1 data: a newer library appearing before the backup step: newer-version, nothing written", async () => {
            const storage = new MemoryStorage({ data: { books: mixedRaw } });
            const h = at(storage, "migrate", "source", (s) => s.map.set(KEYS.BOOKS, NEWER_LIBRARY));
            const s = await makeStore(storage, { hooks: h }).load();
            assert.equal(h.fired, true);
            assert.equal(s.status, "newer-version");
            assert.deepEqual(storage.writtenKeys(), [], "not even the raw v1 backup");
            assert.equal(storage.getItem(KEYS.BOOKS), NEWER_LIBRARY);
            assertLegacyUntouched(storage, mixedRaw);
        });

        test("v1 data: a newer library appearing just before the first write: newer-version, primary untouched", async () => {
            const storage = new MemoryStorage({ data: { books: mixedRaw } });
            const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, NEWER_LIBRARY));
            const s = await makeStore(storage, { hooks: h }).load();
            assert.equal(h.fired, true);
            assert.equal(s.status, "newer-version");
            assert.deepEqual(rawOf(storage), { books: NEWER_LIBRARY, hearts: null });
            assert.deepEqual(storage.writtenKeys(), [KEYS.LEGACY_BACKUP], "only the raw v1 backup, made before the change");
            assertLegacyUntouched(storage, mixedRaw);
        });

        test("no data (fresh start): a newer library appearing just before the first write: nothing written", async () => {
            const storage = new MemoryStorage();
            const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, NEWER_LIBRARY));
            const s = await makeStore(storage, { hooks: h }).load();
            assert.equal(s.status, "newer-version");
            assert.deepEqual(storage.writtenKeys(), []);
            assert.equal(storage.getItem(KEYS.BOOKS), NEWER_LIBRARY);
        });

        test("another tab's healthy library appearing during migration: busy, not overwritten; a reload uses it", async () => {
            // The library another tab wrote when it migrated first (a best-effort lease race).
            const other = new MemoryStorage({ data: { books: mixedRaw } });
            await makeStore(other, { idPrefix: "o" }).load();
            const otherRaw = other.getItem(KEYS.BOOKS);
            const storage = new MemoryStorage({ data: { books: mixedRaw } });
            const h = at(storage, "initial", "source", (s) => s.map.set(KEYS.BOOKS, otherRaw));
            const s = await makeStore(storage, { hooks: h }).load();
            assert.equal(h.fired, true);
            assert.equal(s.status, "busy");
            assert.equal(storage.getItem(KEYS.BOOKS), otherRaw, "the other tab's library is kept");
            const later = await makeStore(storage, { idPrefix: "l" }).load();
            assert.equal(later.status, "ready");
            assert.equal(later.library.books.length, 17);
        });
    });
});

describe("2. every commit write re-checks the lock and both stored records", () => {
    async function readyStore({ lease = false, hooks } = {}) {
        const storage = new MemoryStorage();
        const options = lease ? { locks: null, lease: LEASE_FAST } : {};
        const store = makeStore(storage, { ...options, hooks });
        await store.load();
        await store.commit(addBook({ ...UNREAD_BOOK, title: "Already here" }));
        storage.clearLog();
        return { storage, store, options };
    }

    /** A store whose beforeCheck hook can be set after creation. */
    async function hookedStore({ lease = false } = {}) {
        const slot = { fn: null };
        const made = await readyStore({ lease, hooks: { beforeCheck: (info) => slot.fn?.(info) } });
        return { ...made, setHook: (h) => { slot.fn = h.beforeCheck; } };
    }

    test("lease lost immediately before the Heart Jar write: neither key written; retry later works", async () => {
        const { storage, store, setHook } = await hookedStore({ lease: true });
        const before = rawOf(storage);
        const h = at(storage, "commit", "hearts", stealLease);
        setHook(h);
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(h.fired, true);
        assert.deepEqual([r.ok, r.conflict.code, r.incomplete], [false, "lock-lost", undefined]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().status, "ready", "nothing written, so saving stays possible");
        storage.map.delete(KEYS.LEASE);
        assert.equal((await store.commit(addBook(READ_BOOK))).ok, true);
        assert.equal(store.getState().heartCount, 1);
    });

    for (const mode of ["web-locks", "lease"]) {
        test(`(${mode}) stored data changed immediately before the Heart Jar write: neither key written by this tab`, async () => {
            const { storage, store, setHook } = await hookedStore({ lease: mode === "lease" });
            const heartsBefore = storage.getItem(KEYS.HEARTS);
            let otherRaw;
            setHook(at(storage, "commit", "hearts", (s) => { otherRaw = otherTabWrites(s); }));
            const r = await store.commit(addBook(READ_BOOK));
            assert.deepEqual([r.ok, r.conflict.code], [false, "changed-during-save"]);
            assert.deepEqual(rawOf(storage), { books: otherRaw, hearts: heartsBefore });
        });
    }

    test("lease lost between the Heart Jar and library writes: library not written, journal kept, recovered on next load", async () => {
        const { storage, store, setHook } = await hookedStore({ lease: true });
        const booksBefore = storage.getItem(KEYS.BOOKS);
        setHook(at(storage, "commit", "books", stealLease));
        const r = await store.commit(addBook(READ_BOOK));
        assert.deepEqual([r.ok, r.conflict.code, r.incomplete], [false, "lock-lost", true]);
        assert.equal(storage.getItem(KEYS.BOOKS), booksBefore, "library not written");
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(hearts.tx.id, r.txId, "journal kept (no rollback without the lock)");
        assert.deepEqual(Object.keys(hearts.awarded), r.awarded);
        const s = store.getState();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "reload-required" && n.reason === "incomplete-save"));

        storage.map.delete(KEYS.LEASE); // the other tab is done
        const reloaded = makeStore(storage, { locks: null, lease: LEASE_FAST, idPrefix: "r" });
        const after = await reloaded.load();
        assert.equal(after.status, "ready");
        const notice = after.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual([notice.resolved, notice.restored], [true, r.awarded]);
        assert.deepEqual(after.library.books.map((b) => b.title), ["Already here", "Piranesi"], "no book lost");
        assert.equal(after.heartCount, 1, "one heart");
        const again = await reloaded.commit(addBook({ ...UNREAD_BOOK, title: "Next" }));
        assert.equal(again.ok, true);
        assert.equal(reloaded.getState().heartCount, 1, "never duplicated");
    });

    for (const mode of ["web-locks", "lease"]) {
        test(`(${mode}) stored library changed between the two writes: not overwritten; the next load merges the journal into it`, async () => {
            const { storage, store, setHook } = await hookedStore({ lease: mode === "lease" });
            let otherRaw;
            setHook(at(storage, "commit", "books", (s) => { otherRaw = otherTabWrites(s); }));
            const r = await store.commit(importBooks({
                books: [
                    { id: "imp-a", title: "Imported awarded", author: "x", status: "read", rating: 4 },
                    { id: "imp-u", title: "Imported unread", author: "x", status: "unread" }
                ],
                hearts: { version: 1, awarded: { "imp-a": "2026-11-01T10:00:00.000Z" }, ineligible: {} }
            }));
            assert.deepEqual([r.ok, r.conflict.code, r.incomplete], [false, "changed-during-save", true]);
            assert.equal(storage.getItem(KEYS.BOOKS), otherRaw, "the other tab's library is not overwritten");
            assert.equal(store.getState().status, "read-only");

            const after = await makeStore(storage, { ...(mode === "lease" ? { locks: null, lease: LEASE_FAST } : {}), idPrefix: "r" }).load();
            assert.equal(after.status, "ready");
            assert.deepEqual(after.library.books.map((b) => b.id).sort(), [after.library.books[0].id, "imp-a", "imp-u", "other-tab-1"].sort(),
                "both the other tab's book and the journaled books are there");
            assert.equal(after.heartCount, 1, "the carried award, once");
            assert.deepEqual((await makeStore(storage, { idPrefix: "z" }).load()).notices, [], "reported once");
        });
    }

    test("a save that changes no hearts: check fails before the library write, nothing written, saving stays possible", async () => {
        const { storage, store, setHook } = await hookedStore({ lease: true });
        const before = rawOf(storage);
        setHook(at(storage, "commit", "books", stealLease));
        const r = await store.commit(addBook({ ...UNREAD_BOOK, title: "Unread" }));
        assert.deepEqual([r.ok, r.conflict.code, r.incomplete], [false, "lock-lost", undefined]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().status, "ready");
    });

    test("Web Locks: the checks pass untouched and saves work exactly as before", async () => {
        const { storage, store, setHook } = await hookedStore();
        const steps = [];
        setHook({ beforeCheck: (info) => steps.push(`${info.op}:${info.step}`) });
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.ok, true);
        assert.deepEqual(steps, ["commit:hearts", "commit:books"]);
        assert.equal(store.getState().heartCount, 1);
        assert.equal(read(storage, KEYS.BOOKS).heartTx, read(storage, KEYS.HEARTS).tx.id);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
