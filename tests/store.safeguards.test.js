// Phase 2 second-audit fixes (F1-F8) and the coverage gaps that audit listed.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KEYS } from "../js/storageKeys.js";
import { createStore, DEFAULT_LEASE } from "../js/store.js";
import { addBook, importBooks } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, quotaError, securityError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, counterIds, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const LEASE_FAST = { settleMs: 0, retryDelayMs: 0, retries: 2 };
const FAR_FUTURE = Date.parse("2030-01-01");

const rawOf = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });
const keysWithPrefix = (storage, prefix) => [...storage.map.keys()].filter((k) => k.startsWith(prefix));
const stealLease = (storage) =>
    storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "tab-x", token: "someone-else", expires: FAR_FUTURE }));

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
        if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError();
        return undefined;
    };
    const result = await store.commit(operation);
    storage.onSet = undefined;
    assert.equal(result.incomplete, true, "precondition: the save is incomplete");
    return result;
}

const JOURNALED_IMPORT = importBooks({
    books: [{ id: "journaled-1", title: "Only in the journal", author: "x", status: "unread" }],
    hearts: { version: 1, awarded: {}, ineligible: { "journaled-1": "legacy-previously-read" } }
});

/** v1 data migrated, an import left unfinished, then the library damaged: a recovery store. */
async function recoveryWithUnresolvedJournal({ onSet } = {}) {
    const { storage, store } = await readyStorage({ books: mixedRaw });
    await commitIncomplete(storage, store, JOURNALED_IMPORT);
    storage.map.set(KEYS.BOOKS, "{damaged");
    const journalRaw = storage.getItem(KEYS.HEARTS);
    storage.onSet = onSet;
    const recovering = makeStore(storage, { idPrefix: "r" });
    const s = await recovering.load();
    assert.equal(s.status, "recovery", "precondition");
    storage.clearLog();
    return { storage, store: recovering, journalRaw };
}

describe("F1: a malformed envelope field survives load and save", () => {
    test("non-array `unrecognized` and non-object `migration`: snapshot first, then kept in extra", async () => {
        const { storage } = await readyStorage({ books: mixedRaw });
        const envelope = read(storage, KEYS.BOOKS);
        envelope.unrecognized = { not: "an array" };
        envelope.migration = "weird";
        const raw = JSON.stringify(envelope);
        storage.map.set(KEYS.BOOKS, raw);
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        const notice = s.notices.find((n) => n.code === "repaired");
        assert.equal(storage.getItem(notice.snapshot), raw, "exact pre-repair snapshot");
        const saved = read(storage, KEYS.BOOKS);
        assert.deepEqual(saved.extra["invalid:unrecognized"], { not: "an array" });
        assert.equal(saved.extra["invalid:migration"], "weird");
        assert.deepEqual(saved.unrecognized, []);
        assert.deepEqual((await makeStore(storage).load()).notices, [], "stable after saving");
    });
});

describe("F2: Start fresh / Restore from v1 data never discard an unfinished save's journal", () => {
    for (const action of ["startFresh", "restoreFromLegacy"]) {
        test(`${action}: the Heart Jar record holding the journal is copied byte for byte first`, async () => {
            const { storage, store, journalRaw } = await recoveryWithUnresolvedJournal();
            const r = await store[action]({ confirmed: true });
            assert.equal(r.ok, true);
            const [copyKey] = keysWithPrefix(storage, "lilysLibrary.backup.hearts.");
            assert.equal(storage.getItem(copyKey), journalRaw);
            assert.match(storage.getItem(copyKey), /Only in the journal/);
            const notice = r.state.notices.find((n) => n.code === "journal-preserved");
            assert.equal(notice.key, copyKey);
            assert.equal(store.listBackups().backups.find((b) => b.key === copyKey).deletable, true);
            assert.equal(read(storage, KEYS.HEARTS).ineligible["journaled-1"], "legacy-previously-read", "marks kept as before");
            assertLegacyUntouched(storage, mixedRaw);
        });

        test(`${action}: if the copy cannot be made, nothing is replaced unless explicitly accepted`, async () => {
            const blockCopy = ({ key }) => (key.startsWith("lilysLibrary.backup.hearts.") ? quotaError() : undefined);
            const { storage, store, journalRaw } = await recoveryWithUnresolvedJournal({ onSet: blockCopy });
            const refused = await store[action]({ confirmed: true });
            assert.deepEqual([refused.ok, refused.error, refused.stage], [false, "journal-copy-not-saved", "journal"]);
            assert.equal(storage.getItem(KEYS.HEARTS), journalRaw, "Heart Jar untouched");
            assert.equal(storage.getItem(KEYS.BOOKS), "{damaged", "library untouched");
            assert.equal(store.getState().status, "recovery", "still in recovery");
            const accepted = await store[action]({ confirmed: true, overwriteWithoutCopy: true });
            assert.equal(accepted.ok, true);
        });
    }

    test("a Heart Jar record whose journal holds nothing is not copied", async () => {
        const { storage } = await readyStorage();
        storage.map.set(KEYS.BOOKS, "{damaged");
        const store = makeStore(storage, { idPrefix: "r" });
        await store.load();
        assert.equal((await store.startFresh({ confirmed: true })).ok, true);
        assert.deepEqual(keysWithPrefix(storage, "lilysLibrary.backup.hearts."), []);
    });
});

describe("F3: Restore from v1 data only runs in recovery", () => {
    test("refused in a memory-only session; the session's data is untouched", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw }, onSet: () => securityError() });
        const store = makeStore(storage);
        assert.equal((await store.load()).status, "unavailable");
        store.startMemorySession();
        await store.commit(addBook({ ...UNREAD_BOOK, title: "Added in memory" }));
        for (const action of ["restoreFromLegacy", "startFresh"]) {
            assert.equal((await store[action]({ confirmed: true })).error, "memory-session", action);
        }
        const s = store.getState();
        assert.equal(s.mode, "memory");
        assert.equal(s.library.books.length, 18);
        assert.ok(s.library.books.some((b) => b.title === "Added in memory"));
    });

    test("refused in newer-version status: nothing written", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.BOOKS]: "{damaged", [KEYS.HEARTS]: JSON.stringify({ version: 2 }) } });
        const store = makeStore(storage);
        assert.equal((await store.load()).status, "newer-version");
        storage.clearLog();
        assert.equal((await store.restoreFromLegacy({ confirmed: true })).error, "not-in-recovery");
        assert.deepEqual(storage.writtenKeys(), []);
    });

    for (const action of ["restoreFromLegacy", "startFresh"]) {
        test(`${action}: refused if a newer version wrote the Heart Jar after recovery began; nothing written`, async () => {
            const storage = new MemoryStorage({ data: { books: mixedRaw, [KEYS.BOOKS]: "{damaged" } });
            const store = makeStore(storage);
            assert.equal((await store.load()).status, "recovery");
            storage.map.set(KEYS.HEARTS, JSON.stringify({ version: 2 }));
            storage.clearLog();
            assert.equal((await store[action]({ confirmed: true })).error, "newer-version");
            assert.deepEqual(storage.writtenKeys(), [], "no quarantine copy, no backup");
        });
    }

    test("refused outside recovery (read-only after a failed v1 backup)", async () => {
        const storage = new MemoryStorage({
            data: { books: mixedRaw },
            onSet: ({ key }) => (key.startsWith("lilysLibrary.backup.") ? quotaError() : undefined)
        });
        const store = makeStore(storage);
        assert.equal((await store.load()).status, "read-only");
        assert.equal((await store.restoreFromLegacy({ confirmed: true })).error, "not-in-recovery");
        assert.equal(store.getState().library.books.length, 17, "the preview is still shown");
    });
});

describe("F4: an unresolved save's read-only view includes what it would restore", () => {
    test("the journaled book is shown (marked pending), the heart matches it, nothing is written", async () => {
        const { storage, store } = await readyStorage();
        const failed = await commitIncomplete(storage, store, addBook(READ_BOOK));
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const before = rawOf(storage);
        const s = await makeStore(storage).load();
        assert.equal(s.status, "read-only");
        assert.deepEqual(s.library.books.map((b) => b.id), failed.awarded);
        assert.equal(s.heartCount, 1);
        const notice = s.notices.find((n) => n.code === "incomplete-save");
        assert.deepEqual([notice.resolved, notice.pending, notice.restored], [false, failed.awarded, []]);
        assert.deepEqual(rawOf(storage), before);
    });
});

describe("F5: a repair that cannot be saved leaves the store read-only", () => {
    async function repairableStorage() {
        const { storage } = await readyStorage({ books: mixedRaw });
        const envelope = read(storage, KEYS.BOOKS);
        const readIndex = envelope.books.findIndex((b) => b.status === "read");
        envelope.books[readIndex].id = envelope.books[0].id; // duplicate ID: needs a repair
        storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));
        storage.clearLog();
        return storage;
    }

    test("snapshot fails: read-only, no Heart Jar marks for throwaway IDs, no saves; a later load repairs", async () => {
        const storage = await repairableStorage();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key.startsWith("lilysLibrary.backup.preRepair.") ? quotaError() : undefined);
        for (const prefix of ["x", "y", "z"]) {
            const store = makeStore(storage, { idPrefix: prefix });
            const s = await store.load();
            assert.equal(s.status, "read-only");
            assert.ok(s.notices.some((n) => n.code === "repair-not-saved" && n.error === "quota"));
            assert.equal(s.library.books.length, 17, "data still shown");
            assert.equal(s.heartCount, 0);
            assert.equal((await store.commit(addBook(UNREAD_BOOK))).error, "read-only");
        }
        assert.deepEqual(rawOf(storage), before, "Heart Jar does not grow with each load");
        storage.onSet = undefined;
        const later = await makeStore(storage, { idPrefix: "w" }).load();
        assert.equal(later.status, "ready");
        assert.ok(later.notices.some((n) => n.code === "repaired"));
    });

    test("repair write refused with SecurityError: unavailable (memory session offered), nothing written", async () => {
        const storage = await repairableStorage();
        const before = rawOf(storage);
        storage.onSet = () => securityError();
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.startMemorySession().ok, true);
    });

    test("lock not obtained (lease held elsewhere): repair pending, read-only, nothing written", async () => {
        const storage = await repairableStorage();
        stealLease(storage);
        const before = rawOf(storage);
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "repair-pending"));
        assert.deepEqual(rawOf(storage), before);
    });
});

describe("F6: review packages are never committed", () => {
    test(".gitignore excludes *.patch", () => {
        const lines = readFileSync(new URL("../.gitignore", import.meta.url), "utf8").split(/\r?\n/).map((l) => l.trim());
        assert.ok(lines.includes("*.patch"));
    });
});

describe("F7: an unexpected Heart Jar version is kept when the record is rewritten", () => {
    test("version \"abc\" survives a load that rewrites the Heart Jar", async () => {
        const { storage } = await readyStorage({ books: mixedRaw });
        const hearts = read(storage, KEYS.HEARTS);
        hearts.version = "abc";
        hearts.ineligible = {}; // forces the load to rewrite the record (marks restored from the library)
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        const stored = read(storage, KEYS.HEARTS);
        assert.equal(stored.version, 1);
        assert.equal(stored.extra["invalid:version"], "abc");
    });
});

describe("F8: the lease retry window outlasts a lease left by a crashed tab", () => {
    test("default settings: retry window longer than the lease lifetime", () => {
        assert.ok(DEFAULT_LEASE.retries * DEFAULT_LEASE.retryDelayMs > DEFAULT_LEASE.ttlMs + DEFAULT_LEASE.settleMs);
    });

    test("reopening right after a crash (default lease settings, simulated time): loads ready", async () => {
        const storage = new MemoryStorage();
        let t = Date.parse("2026-12-20T18:00:00.000Z");
        const now = () => new Date(t);
        const sleep = async (ms) => {
            t += ms;
            await new Promise((resolve) => setImmediate(resolve));
        };
        const a = createStore({ storage, now, sleep, locks: null, tabId: "a", generateId: counterIds("a") });
        await a.load();
        await a.commit(addBook(UNREAD_BOOK));
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "crashed", token: "left-behind", expires: t + DEFAULT_LEASE.ttlMs }));
        const b = createStore({ storage, now, sleep, locks: null, tabId: "b", generateId: counterIds("b") });
        const s = await b.load();
        assert.equal(s.status, "ready");
        assert.equal(s.library.books.length, 1);
        assert.equal((await b.commit(addBook(READ_BOOK))).ok, true);
    });
});

describe("coverage gaps from the second audit", () => {
    test("lease lost between the first-run Heart Jar write and the library write: no library written; retry works", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        storage.onSet = ({ key }) => {
            if (key === KEYS.HEARTS && !storage.getItem(KEYS.LEASE)?.includes("someone-else")) stealLease(storage);
            return undefined;
        };
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.ok(s.notices.some((n) => n.code === "load-interrupted"));
        assert.equal(storage.getItem(KEYS.BOOKS), null, "the library write was stopped");
        assert.deepEqual(read(storage, KEYS.HEARTS).awarded, {}, "the Heart Jar written holds no awards");

        storage.onSet = undefined;
        storage.map.delete(KEYS.LEASE);
        const later = await makeStore(storage, { locks: null, lease: LEASE_FAST, idPrefix: "later" }).load();
        assert.equal(later.status, "ready");
        assert.equal(later.library.books.length, 17);
        assert.equal(later.heartCount, 0);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("overlap detected after the Heart Jar write: the tab goes read-only until reloaded", async () => {
        const { storage, store } = await readyStorage();
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? { store: "{\"other\":true}" } : undefined);
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.conflict.code, "overlap-detected");
        const s = store.getState();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "reload-required" && n.reason === "incomplete-save"));
        storage.onSet = undefined;
        assert.equal((await store.commit(addBook(UNREAD_BOOK))).error, "read-only");
    });

    test("two tabs recovering the same unfinished save at once: restored once, reported once, one heart", async () => {
        const { storage, store } = await readyStorage();
        const failed = await commitIncomplete(storage, store, addBook(READ_BOOK));
        const locks = new FakeLockManager();
        const [s1, s2] = await Promise.all([
            makeStore(storage, { locks, tabId: "tab-p" }).load(),
            makeStore(storage, { locks, tabId: "tab-q" }).load()
        ]);
        assert.deepEqual([s1.status, s2.status], ["ready", "ready"]);
        assert.deepEqual(read(storage, KEYS.BOOKS).books.map((b) => b.id), failed.awarded);
        assert.equal(Object.keys(read(storage, KEYS.HEARTS).awarded).length, 1);
        const reports = [...s1.notices, ...s2.notices].filter((n) => n.code === "incomplete-save");
        assert.equal(reports.length, 1);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
