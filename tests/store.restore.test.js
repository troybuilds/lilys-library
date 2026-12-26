// Phase 5: export and import (full restore) through the store, with the
// Phase 2 protections: the cross-tab lock, pre-write checks, the Heart Jar
// journal and safe rollback, the safety backup, and refusals that change
// nothing.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS, KEY_PREFIXES, isDeletableBackupKey } from "../js/storageKeys.js";
import { addBook } from "../js/library.js";
import { parseBackup } from "../js/restore.js";
import { MemoryStorage, FakeLockManager, quotaError, securityError, assertNoLegacyViolations, deferred } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched } from "./support/storeHelpers.js";
import { exportedBackup, edited, LEGACY_RAW } from "./support/backupHelpers.js";

after(() => assertNoLegacyViolations());

const PERSUASION = { title: "Persuasion", author: "Jane Austen", status: "read", rating: 4, lastRead: "2026-06-01" };
const EMMA = { title: "Emma", author: "Jane Austen", status: "unread" };

/** Another browser's library: two books of its own (Persuasion earned a heart). */
async function target({ storage = new MemoryStorage(), locks = new FakeLockManager(), ...options } = {}) {
    const store = makeStore(storage, { tabId: "dst", locks, ...options });
    await store.load();
    const persuasion = await store.commit(addBook(PERSUASION));
    await store.commit(addBook(EMMA));
    return { storage, store, persuasionId: persuasion.bookId };
}

const restore = (store, text, extra = {}) => store.restoreBackup(text, { confirmed: true, expectedRevision: store.getState().revision, ...extra });
const storedBooks = (storage) => read(storage, KEYS.BOOKS).books;
const safetyKeys = (storage) => Object.keys(storage.snapshot()).filter((k) => k.startsWith(KEY_PREFIXES.PRE_RESTORE));
const primary = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });

describe("export", () => {
    test("downloading a backup never writes to storage", async () => {
        const { storage, store } = await target();
        const before = storage.snapshot();
        storage.clearLog();
        const file = store.exportFile();
        assert.equal(JSON.parse(file.text).library.books.length, 2);
        assert.deepEqual(storage.snapshot(), before);
        assert.deepEqual(storage.log, [], "not even a read-back write");
    });

    test("an export can be made from a read-only library and a memory-only session", async () => {
        const blocked = new MemoryStorage({ onSet: () => securityError() });
        const store = makeStore(blocked);
        await store.load();
        assert.equal(store.startMemorySession().ok, true);
        await store.commit(addBook(EMMA));
        assert.equal(JSON.parse(store.exportFile().text).library.books[0].title, "Emma");
    });
});

describe("a valid import", () => {
    test("replaces the library exactly: same books, same IDs, same order, unknown fields kept", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const result = await restore(store, backup.text);
        assert.equal(result.ok, true);
        assert.deepEqual(storedBooks(storage), backup.data.library.books, "stored books are the backup's, byte for byte");
        assert.deepEqual(store.getState().library.books.map((b) => b.id), backup.data.library.books.map((b) => b.id));
        assert.deepEqual(read(storage, KEYS.BOOKS).heartIneligible, backup.data.library.heartIneligible);
        assert.deepEqual(read(storage, KEYS.BOOKS).migration, backup.data.library.migration);
        assert.equal(storedBooks(storage).find((b) => b.title === "Old Favourite").extra.notes, "first edition");
    });

    test("keeps the backup's Heart Jar history exactly, and every heart already earned here", async () => {
        const backup = await exportedBackup();
        const { storage, store, persuasionId } = await target();
        await restore(store, backup.text);
        const hearts = read(storage, KEYS.HEARTS);
        for (const [id, at] of Object.entries(backup.data.hearts.awarded)) assert.equal(hearts.awarded[id], at, `backup heart ${id} kept with its date`);
        for (const [id, why] of Object.entries(backup.data.hearts.ineligible)) assert.equal(hearts.ineligible[id], why);
        assert.ok(persuasionId in hearts.awarded, "the heart earned here is permanent, though the book is no longer listed");
        assert.equal(store.getState().heartCount, 2);
    });

    test("is consistent after a reload: ready, every Read book has a Heart Jar record, journal matched", async () => {
        const backup = await exportedBackup();
        const { storage } = await target();
        const store = makeStore(storage, { tabId: "dst" });
        await store.load();
        await restore(store, backup.text);
        const again = makeStore(storage, { tabId: "dst2" });
        const state = await again.load();
        assert.equal(state.status, "ready");
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(hearts.tx.id, read(storage, KEYS.BOOKS).heartTx, "journal entry acknowledged by the books write");
        for (const book of state.library.books.filter((b) => b.status === "read")) {
            assert.ok(book.id in hearts.awarded || book.id in hearts.ineligible, book.title);
        }
        assert.ok(!state.notices.some((n) => n.code === "incomplete-save"));
    });

    test("first saves the current library as an importable, deletable safety backup", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const before = store.getState().library.books;
        const result = await restore(store, backup.text);
        assert.deepEqual(safetyKeys(storage), [result.safetyBackupKey]);
        assert.equal(isDeletableBackupKey(result.safetyBackupKey), true);
        assert.ok(store.listBackups().backups.some((b) => b.key === result.safetyBackupKey && b.deletable));
        const copy = parseBackup(storage.getItem(result.safetyBackupKey), { now: new Date() });
        assert.equal(copy.ok, true, "the safety backup can itself be imported");
        assert.deepEqual(copy.backup.library.books, JSON.parse(JSON.stringify(before)));
        assert.ok(storage.writtenKeys().indexOf(result.safetyBackupKey) < storage.writtenKeys().lastIndexOf(KEYS.BOOKS), "saved before the library was replaced");
    });

    test("restoring the safety backup brings the previous library back", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const before = JSON.parse(JSON.stringify(store.getState().library.books));
        const { safetyBackupKey } = await restore(store, backup.text);
        const undo = await restore(store, storage.getItem(safetyBackupKey));
        assert.equal(undo.ok, true);
        assert.deepEqual(storedBooks(storage), before);
    });

    test("never touches the v1 key or its backup", async () => {
        const backup = await exportedBackup();
        const storage = new MemoryStorage({ data: { books: LEGACY_RAW } });
        const store = makeStore(storage, { tabId: "dst" });
        await store.load();
        const legacyBackup = storage.getItem(KEYS.LEGACY_BACKUP);
        await restore(store, backup.text);
        assertLegacyUntouched(storage, LEGACY_RAW);
        assert.equal(storage.getItem(KEYS.LEGACY_BACKUP), legacyBackup);
    });

    test("an import into a library with the same books keeps their IDs (no duplicates)", async () => {
        const backup = await exportedBackup();
        const result = await restore(backup.source, backup.text);
        assert.equal(result.ok, true);
        const ids = backup.source.getState().library.books.map((b) => b.id);
        assert.equal(new Set(ids).size, ids.length);
        assert.deepEqual(ids, backup.data.library.books.map((b) => b.id));
    });
});

describe("refusals change nothing", () => {
    test("an invalid file: nothing is written, not even a safety backup", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const before = storage.snapshot();
        for (const text of ["not json", edited(backup.data, (d) => { d.library.books[0].rating = 11; }), edited(backup.data, (d) => { d.schemaVersion = 3; })]) {
            const result = await restore(store, text);
            assert.equal(result.ok, false);
            assert.equal(result.error, "invalid-backup");
            assert.ok(Array.isArray(result.problems));
        }
        assert.deepEqual(storage.snapshot(), before);
        assert.equal(store.getState().status, "ready");
    });

    test("without confirmation nothing happens", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const before = storage.snapshot();
        assert.equal((await store.restoreBackup(backup.text)).error, "confirmation-required");
        assert.equal((await store.restoreBackup(backup.text, { confirmed: "yes" })).error, "confirmation-required");
        assert.deepEqual(storage.snapshot(), before);
    });

    test("the safety backup can't be saved (storage full): the import is refused, the library untouched", async () => {
        const backup = await exportedBackup();
        const storage = new MemoryStorage({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.PRE_RESTORE) ? quotaError() : undefined) });
        const { store } = await target({ storage });
        const before = primary(storage);
        const result = await restore(store, backup.text);
        assert.deepEqual([result.ok, result.error, result.detail], [false, "safety-backup-failed", "quota"]);
        assert.deepEqual(primary(storage), before);
        assert.deepEqual(safetyKeys(storage), []);
        assert.equal(store.getState().status, "ready", "saving still works for other changes");
    });

    test("storage refuses the safety backup outright: refused, and the app offers a memory-only session", async () => {
        const backup = await exportedBackup();
        let block = false;
        const storage = new MemoryStorage({ onSet: () => (block ? securityError() : undefined) });
        const { store } = await target({ storage });
        const before = primary(storage);
        block = true;
        const result = await restore(store, backup.text);
        assert.deepEqual([result.error, result.detail], ["safety-backup-failed", "unavailable"]);
        assert.deepEqual(primary(storage), before);
        assert.equal(store.getState().status, "unavailable");
        assert.equal(store.getState().memorySessionAvailable, true);
    });

    test("a memory-only session can't import (its books couldn't be kept safe first)", async () => {
        const backup = await exportedBackup();
        const store = makeStore(new MemoryStorage({ onSet: () => securityError() }));
        await store.load();
        store.startMemorySession();
        await store.commit(addBook(EMMA));
        const result = await store.restoreBackup(backup.text, { confirmed: true });
        assert.equal(result.error, "memory-session");
        assert.deepEqual(store.getState().library.books.map((b) => b.title), ["Emma"]);
    });

    test("a read-only library can't import", async () => {
        const backup = await exportedBackup();
        const { storage } = await target();
        const blockedLease = new MemoryStorage({ data: storage.snapshot(), onSet: ({ key }) => (key === KEYS.LEASE ? quotaError() : undefined) });
        const store = makeStore(blockedLease, { locks: null });
        const state = await store.load();
        assert.equal(state.status, "read-only");
        const before = blockedLease.snapshot();
        assert.equal((await store.restoreBackup(backup.text, { confirmed: true })).error, "read-only");
        assert.deepEqual(blockedLease.snapshot(), before);
    });

    test("a library saved by a newer version is never replaced", async () => {
        const backup = await exportedBackup();
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: JSON.stringify({ schemaVersion: 3, books: [] }) } });
        const store = makeStore(storage);
        assert.equal((await store.load()).status, "newer-version");
        const before = storage.snapshot();
        assert.equal((await store.restoreBackup(backup.text, { confirmed: true })).error, "newer-version");
        assert.deepEqual(storage.snapshot(), before);
    });

    test("an unfinished save from another tab: reload first; nothing replaced", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target();
        const hearts = read(storage, KEYS.HEARTS);
        storage.setItem(KEYS.HEARTS, JSON.stringify({ ...hearts, tx: { id: "other-tab-tx", awarded: [], at: "2026-12-20T18:00:00.000Z" } }));
        const before = storage.snapshot();
        const result = await restore(store, backup.text);
        assert.equal(result.error, "reload-required");
        assert.deepEqual(storage.snapshot(), before);
    });
});

describe("failures while writing", () => {
    test("the library write fails: the Heart Jar is rolled back; the library is unchanged; the safety backup stays", async () => {
        const backup = await exportedBackup();
        let failBooks = false;
        const storage = new MemoryStorage({ onSet: ({ key }) => (failBooks && key === KEYS.BOOKS ? quotaError() : undefined) });
        const { store } = await target({ storage });
        const before = primary(storage);
        failBooks = true;
        const result = await restore(store, backup.text);
        assert.deepEqual([result.ok, result.error, result.stage], [false, "quota", "books"]);
        assert.deepEqual(primary(storage), before, "both records exactly as before");
        assert.equal(safetyKeys(storage).length, 1);
        assert.equal(store.getState().status, "ready");
    });

    test("the rollback is impossible too: the journal makes the next load consistent, losing nothing", async () => {
        const backup = await exportedBackup();
        let failing = false;
        let heartsWrites = 0;
        const storage = new MemoryStorage({
            onSet: ({ key }) => {
                if (!failing) return undefined;
                if (key === KEYS.BOOKS) return quotaError();
                if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError(); // the rollback
                return undefined;
            }
        });
        const { store } = await target({ storage });
        const previousIds = store.getState().library.books.map((b) => b.id);
        failing = true;
        const result = await restore(store, backup.text);
        assert.equal(result.ok, false);
        assert.equal(result.incomplete, true);
        assert.equal(store.getState().status, "read-only", "this tab stops saving");
        failing = false;

        const reloaded = makeStore(storage, { tabId: "after" });
        const state = await reloaded.load();
        assert.equal(state.status, "ready");
        const ids = state.library.books.map((b) => b.id);
        for (const id of [...previousIds, ...backup.data.library.books.map((b) => b.id)]) assert.ok(ids.includes(id), `${id} is not lost`);
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(hearts.tx.id, read(storage, KEYS.BOOKS).heartTx, "books and Heart Jar match again");
        for (const book of state.library.books.filter((b) => b.status === "read")) {
            assert.ok(book.id in hearts.awarded || book.id in hearts.ineligible, `${book.title} has a Heart Jar record`);
        }
    });

    test("the stored data changes just before the write (another tab, lease fallback): nothing replaced", async () => {
        const backup = await exportedBackup();
        let hook = null;
        const { storage, store } = await target({ locks: null, hooks: { beforeCheck: (info) => hook?.(info) } });
        hook = ({ step }) => {
            if (step === "hearts" || step === "books") {
                hook = null;
                const data = read(storage, KEYS.BOOKS);
                storage.setItem(KEYS.BOOKS, JSON.stringify({ ...data, revision: data.revision + 1 }));
            }
        };
        const before = storage.getItem(KEYS.HEARTS);
        const result = await restore(store, backup.text);
        assert.equal(result.ok, false);
        assert.equal(result.conflict.code, "changed-during-save");
        assert.equal(storage.getItem(KEYS.HEARTS), before);
        assert.notDeepEqual(storedBooks(storage).map((b) => b.title), backup.data.library.books.map((b) => b.title));
    });
});

describe("two tabs", () => {
    test("another tab saved after the preview: refused as library-changed, nothing written", async () => {
        const backup = await exportedBackup();
        const locks = new FakeLockManager();
        const { storage, store } = await target({ locks });
        const seenRevision = store.getState().revision;
        const other = makeStore(storage, { tabId: "other", locks });
        await other.load();
        await other.commit(addBook({ title: "Sense and Sensibility", author: "Jane Austen", status: "unread" }));
        const before = storage.snapshot();
        const result = await store.restoreBackup(backup.text, { confirmed: true, expectedRevision: seenRevision });
        assert.equal(result.conflict.code, "library-changed");
        assert.deepEqual(storage.snapshot(), before, "no safety backup, no replacement");
        assert.ok(store.getState().library.books.some((b) => b.title === "Sense and Sensibility"), "the latest library is shown");
    });

    test("an import and another tab's save never overlap; the other save lands on the restored library", async () => {
        const backup = await exportedBackup();
        const locks = new FakeLockManager();
        const inside = deferred();
        const release = deferred();
        let pause = false;
        const { storage, store } = await target({ locks, hooks: { afterRead: async () => { if (pause) { inside.resolve(); await release.promise; } } } });
        const other = makeStore(storage, { tabId: "other", locks });
        await other.load();
        pause = true;
        const importing = restore(store, backup.text);
        await inside.promise; // the import holds the lock
        const adding = other.commit(addBook({ title: "Mansfield Park", author: "Jane Austen", status: "unread" }));
        await new Promise((r) => setImmediate(r));
        assert.equal(read(storage, KEYS.BOOKS).books.some((b) => b.title === "Mansfield Park"), false, "the other tab waits");
        release.resolve();
        assert.equal((await importing).ok, true);
        assert.equal((await adding).ok, true);
        assert.equal(locks.maxActive, 1);
        assert.deepEqual(storedBooks(storage).map((b) => b.title), [...backup.data.library.books.map((b) => b.title), "Mansfield Park"]);
    });

    test("with the lease fallback (no Web Locks) an import works the same", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target({ locks: null, lease: { ttlMs: 50, settleMs: 0, retryDelayMs: 1, retries: 3 } });
        const result = await restore(store, backup.text);
        assert.equal(result.ok, true);
        assert.deepEqual(storedBooks(storage), backup.data.library.books);
        assert.equal(storage.getItem(KEYS.LEASE), null, "the lease is released");
    });

    test("another tab's lease is respected: busy, nothing replaced", async () => {
        const backup = await exportedBackup();
        const { storage, store } = await target({ locks: null, lease: { ttlMs: 50, settleMs: 0, retryDelayMs: 1, retries: 2 } });
        storage.setItem(KEYS.LEASE, JSON.stringify({ owner: "other", token: "t", expires: Date.parse("2099-01-01T00:00:00.000Z") }));
        const before = primary(storage);
        const result = await restore(store, backup.text);
        assert.equal(result.conflict.code, "busy");
        assert.deepEqual(primary(storage), before);
        assert.deepEqual(safetyKeys(storage), []);
    });
});
