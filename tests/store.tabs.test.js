// Genuinely overlapping commits from two simulated tabs on one storage.
// Tab A is paused INSIDE its critical section (after reading, before
// writing) by the afterRead test hook while tab B tries to commit.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook, editBook, setFavorite } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, deferred, tickingClock } from "./support/memoryStorage.js";
import { makeStore, read, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";

/** Two loaded tabs on one storage. `gateA` pauses tab A's next commit mid-flight. */
async function twoTabs({ locks, sharedLocks = true, lease } = {}) {
    const storage = new MemoryStorage();
    const clock = tickingClock();
    const shared = new FakeLockManager();
    const pickLocks = () => (locks === null ? null : sharedLocks ? shared : new FakeLockManager());
    let gate = null;
    const enteredA = deferred();
    const a = makeStore(storage, {
        tabId: "tab-a",
        now: clock,
        locks: pickLocks(),
        lease,
        hooks: {
            afterRead: async () => {
                if (!gate) return;
                const g = gate;
                gate = null;
                enteredA.resolve();
                await g.promise;
            }
        }
    });
    const b = makeStore(storage, { tabId: "tab-b", now: clock, locks: pickLocks(), lease });
    await a.load();
    await b.load();
    const pauseA = () => {
        gate = deferred();
        return gate;
    };
    return { storage, a, b, pauseA, enteredA: enteredA.promise, shared };
}

describe("Web Locks API: commits are serialized across tabs", () => {
    test("overlapping adds from two tabs: B waits for A, both books survive", async () => {
        const { storage, a, b, pauseA, enteredA, shared } = await twoTabs();
        const gate = pauseA();
        const commitA = a.commit(addBook({ ...UNREAD_BOOK, title: "From A" }));
        await enteredA; // A holds the lock and has read the data
        let bDone = false;
        const commitB = b.commit(addBook({ ...UNREAD_BOOK, title: "From B" })).then((r) => { bDone = true; return r; });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(bDone, false, "B is blocked while A holds the lock");
        assert.equal(read(storage, KEYS.BOOKS).books.length, 0, "nothing written yet");
        gate.resolve();
        const [ra, rb] = await Promise.all([commitA, commitB]);
        assert.equal(ra.ok, true);
        assert.equal(rb.ok, true);
        assert.deepEqual(read(storage, KEYS.BOOKS).books.map((x) => x.title).sort(), ["From A", "From B"]);
        assert.equal(read(storage, KEYS.BOOKS).revision, 3);
        assert.equal(shared.maxActive, 1, "never two critical sections at once");
    });

    test("simultaneous heart awards for different books: both hearts kept", async () => {
        const { storage, a, b, pauseA, enteredA } = await twoTabs();
        const gate = pauseA();
        const commitA = a.commit(addBook({ ...READ_BOOK, title: "A read" }));
        await enteredA;
        const commitB = b.commit(addBook({ ...READ_BOOK, title: "B read" }));
        gate.resolve();
        const [ra, rb] = await Promise.all([commitA, commitB]);
        assert.equal(ra.awarded.length + rb.awarded.length, 2);
        const hearts = read(storage, KEYS.HEARTS);
        assert.equal(Object.keys(hearts.awarded).length, 2);
        assert.equal(read(storage, KEYS.BOOKS).heartTx, hearts.tx.id);
    });

    test("both tabs finish the SAME book at once: one succeeds, the other is a conflict; one heart", async () => {
        const { storage, a, b, pauseA, enteredA } = await twoTabs();
        const { bookId } = await a.commit(addBook(UNREAD_BOOK));
        await b.load();
        const version = b.getState().library.books[0].updatedAt;
        const gate = pauseA();
        const commitA = a.commit(editBook(bookId, { status: "read", rating: 4 }, version));
        await enteredA;
        const commitB = b.commit(editBook(bookId, { status: "read", rating: 2 }, version));
        gate.resolve();
        const [ra, rb] = await Promise.all([commitA, commitB]);
        assert.equal(ra.ok, true);
        assert.equal(rb.error, "conflict");
        assert.equal(rb.conflict.code, "changed-elsewhere");
        assert.equal(Object.keys(read(storage, KEYS.HEARTS).awarded).length, 1);
        assert.equal(read(storage, KEYS.BOOKS).books[0].rating, 4, "A's edit was not overwritten");
        assert.equal(b.getState().library.books[0].rating, 4, "B now shows the latest version");
    });

    test("favorite in one tab while the other deletes: applied in order, nothing resurrected", async () => {
        const { storage, a, b, pauseA, enteredA } = await twoTabs();
        const { bookId } = await a.commit(addBook(UNREAD_BOOK));
        await b.load();
        const gate = pauseA();
        const commitA = a.commit((state, ctx) => ({ ...setFavorite(bookId, true)(state, ctx) }));
        await enteredA;
        const { deleteBook } = await import("../js/library.js");
        const commitB = b.commit(deleteBook(bookId));
        gate.resolve();
        await Promise.all([commitA, commitB]);
        assert.deepEqual(read(storage, KEYS.BOOKS).books, []);
    });
});

describe("lease fallback (no Web Locks API)", () => {
    test("B cannot enter while A holds the lease; with few retries it reports 'busy' and writes nothing", async () => {
        const { storage, a, b, pauseA, enteredA } = await twoTabs({ locks: null, lease: { retries: 2, settleMs: 0, retryDelayMs: 0 } });
        const gate = pauseA();
        const commitA = a.commit(addBook({ ...UNREAD_BOOK, title: "From A" }));
        await enteredA;
        const rb = await b.commit(addBook({ ...UNREAD_BOOK, title: "From B" }));
        assert.equal(rb.error, "conflict");
        assert.equal(rb.conflict.code, "busy");
        gate.resolve();
        assert.equal((await commitA).ok, true);
        assert.deepEqual(read(storage, KEYS.BOOKS).books.map((x) => x.title), ["From A"]);
        assert.equal(storage.getItem(KEYS.LEASE), null, "lease released");
        assert.equal((await b.commit(addBook({ ...UNREAD_BOOK, title: "From B" }))).ok, true, "retry later succeeds");
    });

    test("with enough retries B waits for A and both survive", async () => {
        const { storage, a, b, pauseA, enteredA } = await twoTabs({ locks: null, lease: { retries: 50, settleMs: 0, retryDelayMs: 0 } });
        const gate = pauseA();
        const commitA = a.commit(addBook({ ...READ_BOOK, title: "From A" }));
        await enteredA;
        const commitB = b.commit(addBook({ ...READ_BOOK, title: "From B" }));
        await new Promise((r) => setImmediate(r));
        gate.resolve();
        const [ra, rb] = await Promise.all([commitA, commitB]);
        assert.equal(ra.ok && rb.ok, true);
        assert.equal(read(storage, KEYS.BOOKS).books.length, 2);
        assert.equal(Object.keys(read(storage, KEYS.HEARTS).awarded).length, 2);
    });

    test("if the lease is lost mid-save (taken over), the save is refused", async () => {
        const { storage, a, pauseA, enteredA } = await twoTabs({ locks: null, lease: { settleMs: 0, retryDelayMs: 0 } });
        const gate = pauseA();
        const before = storage.getItem(KEYS.BOOKS);
        const commitA = a.commit(addBook(READ_BOOK));
        await enteredA;
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "tab-x", token: "someone-else", expires: Date.parse("2030-01-01") }));
        gate.resolve();
        const r = await commitA;
        assert.equal(r.conflict.code, "lock-lost");
        assert.equal(storage.getItem(KEYS.BOOKS), before);
        assert.equal(storage.getItem(KEYS.HEARTS).includes("awarded\":{}"), true, "no heart written");
    });

    test("an expired lease from a closed tab does not block saving", async () => {
        const { storage, a } = await twoTabs({ locks: null, lease: { settleMs: 0, retryDelayMs: 0, retries: 1 } });
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "gone", token: "old", expires: 0 }));
        assert.equal((await a.commit(addBook(UNREAD_BOOK))).ok, true);
    });
});

describe("no working cross-tab lock at all (control)", () => {
    test("the pre-write check detects the other tab's write and refuses: no lost update", async () => {
        // Each tab gets its OWN lock manager, so nothing serializes them.
        const { storage, a, b, pauseA, enteredA } = await twoTabs({ sharedLocks: false });
        const gate = pauseA();
        const commitA = a.commit(addBook({ ...READ_BOOK, title: "From A" }));
        await enteredA;
        const rb = await b.commit(addBook({ ...READ_BOOK, title: "From B" }));
        assert.equal(rb.ok, true, "B got in while A was paused");
        gate.resolve();
        const ra = await commitA;
        assert.equal(ra.error, "conflict");
        assert.equal(ra.conflict.code, "changed-during-save");
        assert.deepEqual(read(storage, KEYS.BOOKS).books.map((x) => x.title), ["From B"], "B's save intact");
        assert.equal(Object.keys(read(storage, KEYS.HEARTS).awarded).length, 1, "no stray heart from A");
    });
});

describe("refresh after another tab's change", () => {
    test("refresh() picks up the other tab's books and hearts", async () => {
        const { a, b } = await twoTabs();
        await a.commit(addBook(READ_BOOK));
        assert.equal(b.getState().library.books.length, 0);
        const s = await b.refresh();
        assert.equal(s.library.books.length, 1);
        assert.equal(s.heartCount, 1);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
