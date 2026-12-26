// Phase 3 store additions: when a memory-only session may start (never from
// a view that leaves data out), zero-quota storage (I1), the unfinished-save
// summary in the snapshot, and the guarded "set the unfinished save aside"
// recovery control.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS, KEY_PREFIXES } from "../js/storageKeys.js";
import { addBook } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError, securityError, tickingClock } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { readyStorage, unfinishedSaveStorage, brokenJournalStorage } from "./support/appHelpers.js";
import { fixture } from "./helpers.js";

after(() => assertNoLegacyViolations());

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const LEASE_FAST = { ttlMs: 50, settleMs: 0, retryDelayMs: 1, retries: 3 };
const rawOf = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });
const keysWithPrefix = (storage, prefix) => [...storage.map.keys()].filter((k) => k.startsWith(prefix));
const blockAllWrites = () => securityError();

describe("memory-only sessions start only from a complete view", () => {
    test("ready storage: not available", async () => {
        const store = makeStore(new MemoryStorage());
        const s = await store.load();
        assert.equal(s.memorySessionAvailable, false);
        assert.equal(store.startMemorySession().error, "storage-is-available");
    });

    test("write-blocked storage: available, and the session holds every stored book", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK, UNREAD_BOOK] });
        storage.onSet = blockAllWrites;
        const store = makeStore(storage, { idPrefix: "m" });
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.equal(s.memorySessionAvailable, true);
        const session = store.startMemorySession();
        assert.deepEqual(session.state.library.books.map((b) => b.title), ["Piranesi", "Project Hail Mary"]);
        assert.equal(session.state.memorySessionAvailable, false, "already in one");
    });

    test("a load interrupted while writes are refused stays 'busy' (its view is empty): no memory session; retry offers one", async () => {
        // Lease fallback: the lease expires during the load (so the load is
        // interrupted before its first write) and releasing it is refused.
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        storage.map.delete(KEYS.HEARTS); // the load must write a rebuilt Heart Jar
        const before = rawOf(storage);
        const clock = tickingClock();
        let jumped = false;
        storage.onGet = ({ key }) => {
            if (key === KEYS.HEARTS && !jumped) {
                jumped = true;
                clock.advance(60_000);
            }
            return undefined;
        };
        storage.onRemove = ({ key }) => (key === KEYS.LEASE ? securityError() : undefined);
        const store = makeStore(storage, { locks: null, lease: LEASE_FAST, now: clock, idPrefix: "b" });
        const s = await store.load();
        assert.equal(s.status, "busy");
        assert.ok(s.notices.some((n) => n.code === "load-interrupted"));
        assert.ok(s.notices.some((n) => n.code === "storage-write-blocked"), "still reported");
        assert.equal(s.library.books.length, 0, "the interrupted view is empty");
        assert.equal(s.memorySessionAvailable, false, "never from an empty view");
        assert.equal(store.startMemorySession().error, "storage-is-available");
        assert.deepEqual(rawOf(storage), before, "nothing written");

        storage.onSet = blockAllWrites;
        storage.map.delete(KEYS.LEASE);
        const again = await store.load();
        assert.equal(again.status, "unavailable");
        assert.equal(again.library.books.length, 1, "trying again shows the stored book");
        assert.equal(again.memorySessionAvailable, true);
    });

    test("an unfinished save with writes refused: the memory session includes the journaled book", async () => {
        const { storage, pendingId } = await unfinishedSaveStorage();
        storage.onSet = blockAllWrites;
        const store = makeStore(storage, { idPrefix: "r" });
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.deepEqual(s.unfinishedSave, { pending: [pendingId] });
        const session = store.startMemorySession();
        assert.ok(session.state.library.books.some((b) => b.id === pendingId), "pending book included");
        assert.equal(session.state.heartCount, 1);
    });

    test("a save left unfinished in this tab (stale view) never offers a memory session until a reload", async () => {
        const { storage, store } = await readyStorage();
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS) return securityError();
            if (key === KEYS.HEARTS && ++heartsWrites > 1) return securityError();
            return undefined;
        };
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.incomplete, true);
        const s = store.getState();
        assert.equal(s.status, "read-only");
        assert.equal(s.memorySessionAvailable, false, "this tab's view lacks the journaled book");
        assert.equal(store.startMemorySession().error, "storage-is-available");
        const reloaded = await store.load();
        assert.equal(reloaded.memorySessionAvailable, true);
        assert.ok(reloaded.library.books.some((b) => b.id === r.awarded[0]), "after the reload the view has it");
    });
});

describe("I1: storage with zero quota", () => {
    const zeroQuota = (data = {}) => new MemoryStorage({ data, quota: 0 });

    test("first run: read-only, 'storage-full', memory session offered (empty library)", async () => {
        const storage = zeroQuota();
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "save-failed" && n.error === "quota"));
        assert.ok(s.notices.some((n) => n.code === "storage-full"));
        assert.equal(s.memorySessionAvailable, true);
        assert.equal(store.startMemorySession().ok, true);
        assert.equal((await store.commit(addBook(READ_BOOK))).memoryOnly, true);
        assert.equal(storage.map.size, 0);
    });

    test("v1 data that cannot be backed up: the memory session starts from the migrated view", async () => {
        const storage = zeroQuota({ books: mixedRaw });
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.ok(s.notices.some((n) => n.code === "legacy-backup-failed"));
        assert.equal(s.memorySessionAvailable, true);
        const session = store.startMemorySession();
        assert.equal(session.state.library.books.length, 17);
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("an unfinished save that cannot be restored because storage is full: memory session includes it", async () => {
        const { storage, pendingId } = await unfinishedSaveStorage();
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const store = makeStore(storage, { idPrefix: "q" });
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.equal(s.memorySessionAvailable, true);
        assert.ok(store.startMemorySession().state.library.books.some((b) => b.id === pendingId));
    });

    test("full storage with a ready library keeps saving enabled (quota stays a per-save warning)", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        storage.onSet = ({ key }) => (key.startsWith(KEY_PREFIXES.PROBE) ? quotaError() : undefined);
        const s = await makeStore(storage, { idPrefix: "f" }).load();
        assert.equal(s.status, "ready");
        assert.equal(s.memorySessionAvailable, false);
    });

    test("lease fallback, lease itself cannot be written, nothing stored yet: read-only preview, not 'busy'", async () => {
        for (const [label, onSet] of [["quota", () => quotaError()], ["unavailable", blockAllWrites]]) {
            const storage = new MemoryStorage({ data: { books: mixedRaw }, onSet });
            const store = makeStore(storage, { locks: null, lease: LEASE_FAST });
            const s = await store.load();
            assert.equal(s.status, label === "quota" ? "read-only" : "unavailable", label);
            assert.equal(s.library.books.length, 17, `${label}: the v1 books are shown`);
            assert.equal(s.memorySessionAvailable, true, label);
            assert.equal(store.recoveryDownload().text, mixedRaw);
            assert.equal(storage.map.size, 1, `${label}: nothing written`);
            assertLegacyUntouched(storage, mixedRaw);
        }
    });

    test("lease fallback, lease cannot be written, brand-new start: empty read-only view with a memory session", async () => {
        const storage = new MemoryStorage({ onSet: () => quotaError() });
        const store = makeStore(storage, { locks: null, lease: LEASE_FAST });
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.equal(s.memorySessionAvailable, true);
        assert.equal(storage.map.size, 0);
    });

    test("lease held by another tab (not a storage failure) is still 'busy' when nothing is stored yet", async () => {
        const storage = new MemoryStorage();
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "other", token: "t", expires: Date.parse("2030-01-01") }));
        const s = await makeStore(storage, { locks: null, lease: LEASE_FAST }).load();
        assert.equal(s.status, "busy");
        assert.equal(s.memorySessionAvailable, false);
    });
});

describe("snapshot.unfinishedSave", () => {
    test("null normally; lists the journaled (pending) books while a save is unresolved", async () => {
        const { storage, pendingId } = await unfinishedSaveStorage();
        const healthy = await makeStore(new MemoryStorage()).load();
        assert.equal(healthy.unfinishedSave, null);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const s = await makeStore(storage, { idPrefix: "u" }).load();
        assert.deepEqual(s.unfinishedSave, { pending: [pendingId] });
        storage.onSet = undefined;
        const resolved = await makeStore(storage, { idPrefix: "v" }).load();
        assert.equal(resolved.status, "ready");
        assert.equal(resolved.unfinishedSave, null);
    });
});

describe("discardUnfinishedSave (stuck-recovery control)", () => {
    async function stuck() {
        const { storage } = await brokenJournalStorage();
        const store = makeStore(storage, { idPrefix: "d" });
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.ok(s.unfinishedSave);
        return { storage, store };
    }

    test("requires confirmation; refused when there is no unfinished save", async () => {
        const { store } = await stuck();
        assert.equal((await store.discardUnfinishedSave()).error, "confirmation-required");
        const healthy = makeStore(new MemoryStorage());
        await healthy.load();
        assert.equal((await healthy.discardUnfinishedSave({ confirmed: true })).error, "no-unfinished-save");
    });

    test("copies the Heart Jar record (journal included) to a backup, removes only the journal, keeps hearts", async () => {
        const { storage, pendingId } = await unfinishedSaveStorage();
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const store = makeStore(storage, { idPrefix: "d" });
        await store.load();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined); // still full for books
        const r = await store.discardUnfinishedSave({ confirmed: true });
        assert.equal(r.ok, true);
        assert.equal(storage.getItem(r.backupKey), before.hearts, "exact copy kept");
        assert.ok(r.backupKey.startsWith(KEY_PREFIXES.HEARTS_BACKUP));
        assert.equal(storage.getItem(KEYS.BOOKS), before.books, "the library is not written");
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(hearts.tx, undefined);
        assert.ok(pendingId in hearts.awarded, "the earned heart is permanent");
        assert.equal(r.state.status, "ready");
        assert.equal(r.state.unfinishedSave, null);
        assert.equal(r.state.heartCount, 1);
        assert.ok(r.state.notices.some((n) => n.code === "unfinished-save-discarded" && n.backupKey === r.backupKey && n.discardedBooks === 1));
        assert.equal(r.state.recovery, null);
    });

    test("an unrestorable journal: discarding gets the library out of read-only", async () => {
        const { storage, store } = await stuck();
        const r = await store.discardUnfinishedSave({ confirmed: true });
        assert.equal(r.ok, true);
        assert.equal(r.state.status, "ready");
        assert.match(storage.getItem(r.backupKey), /tx-broken/);
        assert.equal((await store.commit(addBook(UNREAD_BOOK))).ok, true);
    });

    test("backup copy refused: nothing written unless explicitly accepted", async () => {
        const { storage, store } = await stuck();
        const before = rawOf(storage);
        storage.onSet = ({ key }) => (key.startsWith(KEY_PREFIXES.HEARTS_BACKUP) ? quotaError() : undefined);
        const refused = await store.discardUnfinishedSave({ confirmed: true });
        assert.deepEqual([refused.error, refused.detail], ["journal-copy-not-saved", "quota"]);
        assert.deepEqual(rawOf(storage), before);
        assert.equal(store.getState().status, "read-only", "still stuck, still read-only");
        const accepted = await store.discardUnfinishedSave({ confirmed: true, overwriteWithoutCopy: true });
        assert.equal(accepted.ok, true);
        assert.equal(accepted.backupKey, null);
    });

    test("refused (nothing written) if the Heart Jar changed since it was shown", async () => {
        const { storage, store } = await stuck();
        const hearts = read(storage, KEYS.HEARTS);
        hearts.tx.at = "2026-12-21T00:00:00.000Z"; // another tab rewrote it
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        const before = rawOf(storage);
        storage.clearLog();
        assert.equal((await store.discardUnfinishedSave({ confirmed: true })).error, "state-changed");
        assert.deepEqual(rawOf(storage), before);
        assert.deepEqual(storage.writtenKeys(), []);
    });

    test("refused if the save was resolved elsewhere meanwhile, or the data is from a newer version", async () => {
        const { storage, store } = await stuck();
        const books = read(storage, KEYS.BOOKS);
        storage.map.set(KEYS.BOOKS, JSON.stringify({ ...books, heartTx: "tx-broken" }));
        assert.equal((await store.discardUnfinishedSave({ confirmed: true })).error, "state-changed");
        storage.map.set(KEYS.BOOKS, JSON.stringify({ ...books, schemaVersion: 3 }));
        assert.equal((await store.discardUnfinishedSave({ confirmed: true })).error, "newer-version");
    });

    test("refused (nothing written) if the data changes between the backup copy and the write", async () => {
        const { storage } = await brokenJournalStorage();
        let other = null;
        const store = makeStore(storage, {
            idPrefix: "g",
            hooks: {
                beforeCheck: ({ op, step }) => {
                    if (op === "discard" && step === "hearts") {
                        other = storage.getItem(KEYS.BOOKS).replace('"revision":', '"other":true,"revision":');
                        storage.map.set(KEYS.BOOKS, other);
                    }
                }
            }
        });
        await store.load();
        const heartsBefore = storage.getItem(KEYS.HEARTS);
        const r = await store.discardUnfinishedSave({ confirmed: true });
        assert.deepEqual([r.error, r.conflict?.code], ["conflict", "changed-during-save"]);
        assert.equal(storage.getItem(KEYS.HEARTS), heartsBefore, "the Heart Jar is untouched");
        assert.equal(storage.getItem(KEYS.BOOKS), other, "the other tab's data is untouched");
    });

    test("not in a memory-only session", async () => {
        const { storage } = await unfinishedSaveStorage();
        storage.onSet = blockAllWrites;
        const store = makeStore(storage, { idPrefix: "n" });
        assert.equal((await store.load()).status, "unavailable");
        store.startMemorySession();
        assert.equal((await store.discardUnfinishedSave({ confirmed: true })).error, "memory-session");
    });

    test("with the lease fallback", async () => {
        const { storage } = await brokenJournalStorage();
        const store = makeStore(storage, { locks: null, lease: LEASE_FAST });
        assert.equal((await store.load()).status, "read-only");
        const r = await store.discardUnfinishedSave({ confirmed: true });
        assert.equal(r.ok, true);
        assert.equal(storage.getItem(KEYS.LEASE), null, "lease released");
    });
});
