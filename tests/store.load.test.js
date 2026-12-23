import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { heartCount } from "../js/hearts.js";
import { addBook } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, quotaError, securityError } from "./support/memoryStorage.js";
import { makeStore, read, assertLegacyUntouched, READ_BOOK } from "./support/storeHelpers.js";
import { fixture } from "./helpers.js";

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const starters = fixture("starters.json").variants;

const backupKeys = (storage) => [...storage.map.keys()].filter((k) => k.startsWith("lilysLibrary.backup.")).sort();

describe("first run", () => {
    test("no data at all: an empty library is written immediately (D1), Heart Jar first", async () => {
        const storage = new MemoryStorage();
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.deepEqual(s.library.books, []);
        assert.deepEqual(storage.writtenKeys(), [KEYS.HEARTS, KEYS.BOOKS]);
        const books = read(storage, KEYS.BOOKS);
        assert.equal(books.revision, 1);
        assert.equal(books.migration.from, null);
        assert.equal(books.heartTx, read(storage, KEYS.HEARTS).tx.id);
        assert.deepEqual(s.notices.map((n) => n.code), ["fresh-start"]);
        assertLegacyUntouched(storage, null);
    });

    for (const variant of ["A", "B", "C", "D"]) {
        test(`untouched starter variant ${variant}: skipped, empty library, raw backup still made`, async () => {
            const raw = JSON.stringify(starters[variant].data);
            const storage = new MemoryStorage({ data: { books: raw } });
            const s = await makeStore(storage).load();
            assert.equal(s.status, "ready");
            assert.deepEqual(s.library.books, []);
            assert.equal(storage.getItem(KEYS.LEGACY_BACKUP), raw);
            assert.equal(read(storage, KEYS.BOOKS).migration.skippedStarterVariant, variant);
            assert.ok(s.notices.some((n) => n.code === "skipped-starter" && n.variant === variant));
            assertLegacyUntouched(storage, raw);
        });
    }

    test("real legacy data: backup first, then hearts, then books; everything preserved", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.deepEqual(storage.writtenKeys(), [KEYS.LEGACY_BACKUP, KEYS.HEARTS, KEYS.BOOKS]);
        assert.equal(storage.getItem(KEYS.LEGACY_BACKUP), mixedRaw, "byte-for-byte backup");
        assert.equal(s.library.books.length, 17);
        assert.equal(s.heartCount, 0, "no retroactive hearts");
        const readIds = s.library.books.filter((b) => b.status === "read").map((b) => b.id).sort();
        assert.deepEqual(Object.keys(s.hearts.ineligible).sort(), readIds);
        assert.deepEqual(Object.keys(read(storage, KEYS.BOOKS).heartIneligible).sort(), readIds, "marks stored with the books too");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("an identical existing backup is reused; a different one gets a new key, original untouched", async () => {
        const same = new MemoryStorage({ data: { books: mixedRaw, [KEYS.LEGACY_BACKUP]: mixedRaw } });
        await makeStore(same).load();
        assert.deepEqual(backupKeys(same), [KEYS.LEGACY_BACKUP]);

        const different = new MemoryStorage({ data: { books: mixedRaw, [KEYS.LEGACY_BACKUP]: "[older]" } });
        await makeStore(different).load();
        const keys = backupKeys(different);
        assert.equal(keys.length, 2);
        assert.equal(different.getItem(KEYS.LEGACY_BACKUP), "[older]");
        assert.equal(different.getItem(keys[1]), mixedRaw);
        assert.match(keys[1], /^lilysLibrary\.backup\.legacy\.\d{4}-\d{2}-\d{2}T[\d:.]+Z\.[A-Za-z0-9]+$/);
    });

    test("D2: if the raw backup cannot be written, nothing is migrated persistently", async () => {
        const storage = new MemoryStorage({
            data: { books: mixedRaw },
            onSet: ({ key }) => (key.startsWith("lilysLibrary.backup.") ? quotaError() : undefined)
        });
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "read-only");
        assert.equal(storage.getItem(KEYS.BOOKS), null);
        assert.equal(storage.getItem(KEYS.HEARTS), null);
        assert.equal(s.library.books.length, 17, "data still viewable");
        assert.ok(s.notices.some((n) => n.code === "legacy-backup-failed" && n.error === "quota"));
        const download = store.recoveryDownload();
        assert.equal(download.text, mixedRaw);
        assert.equal((await store.commit(addBook(READ_BOOK))).error, "read-only");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("damaged legacy data: recovery, nothing written over it", async () => {
        const storage = new MemoryStorage({ data: { books: "{not json" } });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "recovery");
        assert.equal(s.recovery.source, "legacy");
        assert.equal(storage.getItem(KEYS.BOOKS), null);
        assertLegacyUntouched(storage, "{not json");
    });

    test("two tabs opening the app at the same moment migrate exactly once", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const locks = new FakeLockManager();
        const [a, b] = await Promise.all([
            makeStore(storage, { tabId: "tab-a", locks }).load(),
            makeStore(storage, { tabId: "tab-b", locks }).load()
        ]);
        assert.equal(storage.writtenKeys().filter((k) => k === KEYS.BOOKS).length, 1);
        assert.deepEqual(a.library.books.map((x) => x.id), b.library.books.map((x) => x.id));
        assert.equal(locks.maxActive, 1);
    });

    test("same, with the localStorage lease fallback", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const [a, b] = await Promise.all([
            makeStore(storage, { tabId: "tab-a", locks: null }).load(),
            makeStore(storage, { tabId: "tab-b", locks: null }).load()
        ]);
        assert.equal(storage.writtenKeys().filter((k) => k === KEYS.BOOKS).length, 1);
        assert.deepEqual(a.library.books.map((x) => x.id), b.library.books.map((x) => x.id));
        assert.equal(storage.getItem(KEYS.LEASE), null, "lease released");
    });
});

describe("loading v2 data", () => {
    async function migratedStorage() {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        await makeStore(storage).load();
        storage.clearLog();
        return storage;
    }

    test("valid data: nothing is written on load", async () => {
        const storage = await migratedStorage();
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.deepEqual(storage.writtenKeys(), []);
        assert.deepEqual(s.notices, []);
    });

    test("newer-version library: read-only, nothing written (protects future data)", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: JSON.stringify({ schemaVersion: 3, books: [] }) } });
        const s = await makeStore(storage).load();
        assert.equal(s.status, "newer-version");
        assert.deepEqual(storage.writtenKeys({ includeBookkeeping: false }), []);
    });

    test("newer-version Heart Jar: read-only, nothing written", async () => {
        const storage = await migratedStorage();
        storage.map.set(KEYS.HEARTS, JSON.stringify({ version: 2, awarded: {}, ineligible: {}, sparkle: true }));
        const s = await makeStore(storage).load();
        assert.equal(s.status, "newer-version");
        assert.deepEqual(storage.writtenKeys(), []);
    });

    for (const damaged of ["{", "null", "[]", "{}", "\"text\""]) {
        test(`damaged library ${JSON.stringify(damaged)}: copied aside, recovery, never overwritten`, async () => {
            const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: damaged } });
            const store = makeStore(storage);
            const s = await store.load();
            assert.equal(s.status, "recovery");
            assert.equal(storage.getItem(KEYS.BOOKS), damaged);
            assert.equal(storage.getItem(s.recovery.quarantineKey), damaged);
            assert.equal((await store.commit(addBook(READ_BOOK))).error, "recovery");
            assert.equal(storage.getItem(KEYS.BOOKS), damaged);
        });
    }

    test("D3: Heart Jar missing while books exist: rebuilt, no retroactive hearts", async () => {
        const storage = await migratedStorage();
        storage.map.delete(KEYS.HEARTS);
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.equal(s.heartCount, 0);
        assert.ok(s.notices.some((n) => n.code === "hearts-rebuilt"));
        for (const book of s.library.books.filter((b) => b.status === "read")) assert.ok(book.id in s.hearts.ineligible);
    });

    test("D3: damaged Heart Jar is copied aside before rebuilding", async () => {
        const storage = await migratedStorage();
        storage.map.set(KEYS.HEARTS, "{garbage");
        const s = await makeStore(storage).load();
        const notice = s.notices.find((n) => n.code === "hearts-damaged");
        assert.equal(storage.getItem(notice.quarantineKey), "{garbage");
        assert.equal(s.heartCount, 0);
    });

    test("D3: if the damaged Heart Jar cannot be copied aside, it is not overwritten", async () => {
        const storage = await migratedStorage();
        storage.map.set(KEYS.HEARTS, "{garbage");
        storage.onSet = ({ key }) => (key.startsWith("lilysLibrary.corrupt.") ? quotaError() : undefined);
        const s = await makeStore(storage).load();
        assert.equal(s.status, "read-only");
        assert.equal(storage.getItem(KEYS.HEARTS), "{garbage");
    });

    test("D8: data needing repair is snapshotted, then saved, and IDs stay stable", async () => {
        const storage = await migratedStorage();
        const envelope = read(storage, KEYS.BOOKS);
        envelope.books[1].id = envelope.books[0].id; // duplicate ID
        const raw = JSON.stringify(envelope);
        storage.map.set(KEYS.BOOKS, raw);
        const first = await makeStore(storage, { idPrefix: "x" }).load();
        const notice = first.notices.find((n) => n.code === "repaired");
        assert.equal(storage.getItem(notice.snapshot), raw, "exact pre-repair copy");
        const second = await makeStore(storage, { idPrefix: "y" }).load();
        assert.deepEqual(second.library.books.map((b) => b.id), first.library.books.map((b) => b.id));
        assert.deepEqual(second.notices, []);
    });

    test("D8: a Read book that gets a new ID during repair can never earn a retroactive heart", async () => {
        const storage = await migratedStorage();
        const envelope = read(storage, KEYS.BOOKS);
        const readIndex = envelope.books.findIndex((b) => b.status === "read");
        envelope.books[readIndex].id = envelope.books[0].id; // the Read book loses its ID
        storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));
        const s = await makeStore(storage, { idPrefix: "z" }).load();
        const repaired = s.library.books[readIndex];
        assert.notEqual(repaired.id, envelope.books[0].id);
        assert.equal(s.library.heartIneligible[repaired.id], "repaired-id");
        assert.equal(s.heartCount, 0);
        assert.equal((await makeStore(storage).load()).heartCount, 0);
    });

    test("D4: a genuinely missing heart is recovered once; imported and migrated books never are", async () => {
        const storage = await migratedStorage();
        const store = makeStore(storage);
        await store.load();
        await store.commit(addBook(READ_BOOK));
        // Simulate a lost award (e.g. a rollback racing another tab), plus an
        // imported Read book whose Heart Jar mark was lost (library mark kept).
        const hearts = read(storage, KEYS.HEARTS);
        const earnedId = Object.keys(hearts.awarded)[0];
        delete hearts.awarded[earnedId];
        const envelope = read(storage, KEYS.BOOKS);
        envelope.books.push({ ...envelope.books.find((b) => b.id === earnedId), id: "imported-1" });
        envelope.heartIneligible["imported-1"] = "imported-read";
        const migratedReadId = envelope.books.find((b) => b.status === "read" && b.id !== earnedId).id;
        delete hearts.ineligible[migratedReadId];
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        storage.map.set(KEYS.BOOKS, JSON.stringify(envelope));

        const s = await makeStore(storage).load();
        assert.deepEqual(s.notices.find((n) => n.code === "hearts-recovered").awarded, [earnedId]);
        assert.equal(s.heartCount, 1);
        assert.equal(s.hearts.ineligible["imported-1"], "imported-read");
        assert.ok(migratedReadId in s.hearts.ineligible, "migrated mark restored from the library");
        const again = await makeStore(storage).load();
        assert.equal(again.heartCount, 1, "never twice");
    });
});

describe("storage availability (D11, requirement 4)", () => {
    test("no storage object: unavailable; an explicitly labeled memory-only session works", async () => {
        const store = makeStore(null);
        const s = await store.load();
        assert.equal(s.status, "unavailable");
        assert.equal((await store.commit(addBook(READ_BOOK))).error, "unavailable");
        const session = store.startMemorySession();
        assert.equal(session.state.mode, "memory");
        assert.ok(session.state.notices.some((n) => n.code === "memory-only"));
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.ok, true);
        assert.equal(r.memoryOnly, true);
        assert.equal(store.getState().heartCount, 1);
        assert.match(store.exportFile().text, /Piranesi/);
    });

    test("storage that throws on access is 'unavailable', not 'full'", async () => {
        const storage = new MemoryStorage({ onGet: () => securityError() });
        assert.equal((await makeStore(storage).load()).status, "unavailable");
    });

    test("a memory session is only offered when storage is really unavailable", async () => {
        const store = makeStore(new MemoryStorage());
        await store.load();
        assert.equal(store.startMemorySession().error, "storage-is-available");
    });

    test("a failing probe only warns; saving stays enabled and real writes decide", async () => {
        const storage = new MemoryStorage({ onSet: ({ key }) => (key.startsWith("lilysLibrary.probe.") ? quotaError() : undefined) });
        const store = makeStore(storage);
        const s = await store.load();
        assert.equal(s.status, "ready");
        assert.ok(s.notices.some((n) => n.code === "storage-may-be-full"));
        assert.equal((await store.commit(addBook(READ_BOOK))).ok, true);
    });

    test("storage that is genuinely full still loads existing data and reports per write", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw } });
        const store = makeStore(storage);
        await store.load();
        storage.quota = storage.usedChars(); // completely full now
        const s = await makeStore(storage).load();
        assert.equal(s.status, "ready");
        assert.equal(s.library.books.length, 17);
        const r = await store.commit(addBook(READ_BOOK));
        assert.equal(r.ok, false);
        assert.equal(r.error, "quota");
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
