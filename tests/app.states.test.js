// The whole app in every Phase 2 store state: what is shown, what can be
// done, and that no recovery path discards data silently.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS, KEY_PREFIXES } from "../js/storageKeys.js";
import { addBook } from "../js/library.js";
import { startApp } from "../js/app.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, quotaError, securityError, tickingClock, instantSleep } from "./support/memoryStorage.js";
import { makeStore, counterIds, read, assertLegacyUntouched, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { fakeWindow } from "./support/fakeDom.js";
import { startOn, readyStorage, unfinishedSaveStorage, brokenJournalStorage, storedBooks, settle, domHelpers, freezeSnapshots } from "./support/appHelpers.js";
import { fixture } from "./helpers.js";

after(() => assertNoLegacyViolations());

const mixedRaw = JSON.stringify(fixture("mixed-history.json").data);
const keysWithPrefix = (storage, prefix) => [...storage.map.keys()].filter((k) => k.startsWith(prefix));
const rawOf = (storage) => ({ books: storage.getItem(KEYS.BOOKS), hearts: storage.getItem(KEYS.HEARTS) });
const DUNE = { title: "Dune", author: "Frank Herbert", status: "unread" };
const heldLease = () => JSON.stringify({ owner: "other-tab", token: "t", expires: Date.parse("2030-01-01") });

function assertReadOnlyUi(ctx) {
    assert.equal(ctx.$("bookFieldset").disabled, true, "form disabled");
    assert.equal(ctx.$("addBookButton").disabled, true);
    for (const card of ctx.cards()) {
        for (const button of card.query({ tag: "button" })) assert.equal(button.disabled, true, "card buttons disabled");
    }
}

describe("loading", () => {
    test("shows 'Opening your library…' until the load finishes", async () => {
        const win = fakeWindow();
        const app = startApp(win, { store: { sleep: instantSleep } });
        const { bannerTitle, $ } = domHelpers(win.document);
        assert.equal(bannerTitle(), "Opening your library…");
        assert.equal($("searchButton").disabled, true);
        assert.equal($("bookFieldset").disabled, true);
        await app.ready;
        assert.equal($("statusBanner").hidden, true);
        assert.equal($("searchButton").disabled, false);
    });
});

describe("busy (load-interrupted / lock held while nothing is stored yet)", () => {
    test("retries automatically, then succeeds when the other tab is done", async () => {
        const storage = new MemoryStorage();
        storage.map.set(KEYS.LEASE, heldLease());
        const win = fakeWindow({ storage, locks: null });
        const realSetTimeout = win.setTimeout;
        win.setTimeout = (fn, ms) => {
            storage.map.delete(KEYS.LEASE); // the other tab finished
            return realSetTimeout(fn, ms);
        };
        const app = startApp(win, { store: { sleep: instantSleep, lease: { ttlMs: 50, settleMs: 0, retryDelayMs: 1, retries: 2 } } });
        await app.ready;
        assert.equal(app.store.getState().status, "ready");
        assert.deepEqual(win.timers, [400], "one automatic retry was needed");
    });

    test("after the automatic retries: 'Try again' (nothing shown or changed meanwhile)", async () => {
        const storage = new MemoryStorage();
        storage.map.set(KEYS.LEASE, heldLease());
        const ctx = await startOn({ storage, locks: null });
        assert.equal(ctx.app.store.getState().status, "busy");
        assert.equal(ctx.bannerTitle(), "Your library is busy in another tab");
        assert.deepEqual(ctx.bannerButtons(), ["Try again"]);
        assertReadOnlyUi(ctx);
        assert.deepEqual([...storage.map.keys()], [KEYS.LEASE], "nothing written");
        storage.map.delete(KEYS.LEASE);
        await ctx.clickBanner("Try again");
        assert.equal(ctx.app.store.getState().status, "ready");
        assert.equal(ctx.bannerVisible(), false);
    });
});

describe("read-only", () => {
    test("lock unavailable (another tab holds the lease): books shown, changes paused, Try again", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        storage.map.set(KEYS.LEASE, heldLease());
        const ctx = await startOn({ storage, locks: null });
        assert.equal(ctx.bannerTitle(), "Your library is busy in another tab");
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary"]);
        assertReadOnlyUi(ctx);
        storage.map.delete(KEYS.LEASE);
        await ctx.clickBanner("Try again");
        assert.equal(ctx.bannerVisible(), false);
        assert.equal(ctx.$("bookFieldset").disabled, false);
    });

    test("repair not saved: shown read-only with Try again; retry repairs and reports it", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        const books = read(storage, KEYS.BOOKS);
        books.books[0].rating = "five";
        storage.map.set(KEYS.BOOKS, JSON.stringify(books));
        storage.onSet = ({ key }) => (key.startsWith(KEY_PREFIXES.PRE_REPAIR) ? quotaError() : undefined);
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your library needs a small repair");
        assert.deepEqual(ctx.bannerButtons(), ["Try again", "Download a backup", "Continue without saving"], "full storage (I1)");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        assertReadOnlyUi(ctx);
        storage.onSet = undefined;
        await ctx.clickBanner("Try again");
        assert.equal(ctx.bannerVisible(), false);
        assert.ok(ctx.messageTexts().some((t) => /automatic repair/.test(t)));
        assert.equal(keysWithPrefix(storage, KEY_PREFIXES.PRE_REPAIR).length, 1, "the pre-repair copy was kept");
    });

    test("v1 backup failed: nothing changed, original data downloadable", async () => {
        const storage = new MemoryStorage({ data: { books: mixedRaw }, onSet: ({ key }) => (key === KEYS.LEGACY_BACKUP ? quotaError() : undefined) });
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your library couldn't be upgraded yet");
        assert.equal(ctx.cards().length, 17, "the books are shown");
        assertReadOnlyUi(ctx);
        await ctx.clickBanner("Download the original data");
        assert.equal(ctx.win.downloads.at(-1).text, mixedRaw);
        assert.equal(storage.getItem(KEYS.BOOKS), null, "nothing migrated");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("damaged Heart Jar that can't be copied: damaged data downloadable, nothing changed", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        storage.map.set(KEYS.HEARTS, "{bad");
        storage.onSet = ({ key }) => (key.startsWith(KEY_PREFIXES.CORRUPT_HEARTS) ? quotaError() : undefined);
        const before = rawOf(storage);
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your Heart Jar data is damaged");
        await ctx.clickBanner("Download the damaged data");
        assert.equal(ctx.win.downloads.at(-1).text, "{bad");
        assert.deepEqual(rawOf(storage), before);
    });

    test("I1: zero-quota storage on first run: explained, and a memory session is offered", async () => {
        const storage = new MemoryStorage({ quota: 0 });
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your library couldn't be saved in this browser");
        assert.match(ctx.bannerText(), /storage is full/);
        await ctx.clickBanner("Continue without saving");
        assert.equal(ctx.app.store.getState().mode, "memory");
        await ctx.addViaForm(DUNE);
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        assert.equal(storage.map.size, 0);
    });
});

describe("an unfinished save (journal) that a load could not complete", () => {
    async function stuckApp(options = {}) {
        const { storage, pendingId } = await unfinishedSaveStorage();
        storage.onSet = ({ key }) => (key === KEYS.BOOKS ? quotaError() : undefined);
        const ctx = await startOn({ storage, ...options });
        return { ...ctx, pendingId };
    }

    test("the journaled book is shown, marked 'Not saved yet'; nothing can be changed", async () => {
        const ctx = await stuckApp();
        assert.equal(ctx.bannerTitle(), "A save didn't finish");
        assert.match(ctx.bannerText(), /1 book is marked “Not saved yet”/);
        assert.deepEqual(ctx.cardTitles(), ["Already here", "Piranesi"]);
        assert.match(ctx.card(ctx.pendingId).getAttribute("class"), /pending/);
        assert.equal(ctx.card(ctx.pendingId).query({ tag: "p" })[0].textContent, "Not saved yet");
        assertReadOnlyUi(ctx);
        assert.deepEqual(ctx.bannerButtons(), ["Try again", "Download a backup", "Download recovery data", "Set the unfinished save aside", "Continue without saving"]);
    });

    test("the backup includes the journaled book; recovery data is the raw Heart Jar record", async () => {
        const ctx = await stuckApp();
        await ctx.clickBanner("Download a backup");
        const backup = JSON.parse(ctx.win.downloads.at(-1).text);
        assert.deepEqual(backup.library.books.map((b) => b.title), ["Already here", "Piranesi"]);
        assert.ok(ctx.win.document.clickedDownloads.at(-1).filename.startsWith("lilys-library-backup-"));
        await ctx.clickBanner("Download recovery data");
        assert.equal(ctx.win.downloads.at(-1).text, ctx.storage.getItem(KEYS.HEARTS));
    });

    test("Try again once storage has room: the book is restored, exactly one heart", async () => {
        const ctx = await stuckApp();
        ctx.storage.onSet = undefined;
        await ctx.clickBanner("Try again");
        assert.equal(ctx.bannerVisible(), false);
        assert.ok(ctx.messageTexts().some((t) => /has now been completed\. 1 book was restored/.test(t)));
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.title), ["Already here", "Piranesi"]);
        assert.equal(ctx.app.store.getState().heartCount, 1);
        assert.equal(ctx.card(ctx.pendingId).getAttribute("class"), "book-card");
    });

    test("a memory session (storage full) includes the journaled book", async () => {
        const ctx = await stuckApp();
        await ctx.clickBanner("Continue without saving");
        assert.equal(ctx.app.store.getState().mode, "memory");
        assert.deepEqual(ctx.cardTitles(), ["Already here", "Piranesi"]);
        assert.equal(ctx.app.store.getState().heartCount, 1);
    });

    test("writes refused: unavailable, and the memory session still includes the journaled book", async () => {
        const { storage, pendingId } = await unfinishedSaveStorage();
        storage.onSet = () => securityError();
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "This browser isn't allowing Lily's Library to save");
        assert.match(ctx.bannerText(), /1 book is marked “Not saved yet”.*included if you continue without saving/);
        assert.match(ctx.card(pendingId).getAttribute("class"), /pending/);
        await ctx.clickBanner("Continue without saving");
        assert.ok(ctx.cardIds().includes(pendingId));
    });

    test("setting it aside: needs a downloaded backup, then confirmation; a copy is kept; hearts stay", async () => {
        let answer = false;
        const ctx = await stuckApp({ confirm: () => answer });
        const before = rawOf(ctx.storage);
        await ctx.clickBanner("Set the unfinished save aside");
        assert.ok(ctx.messageTexts().some((t) => /download a backup first/.test(t)));
        assert.equal(ctx.win.confirms.length, 0, "not even asked yet");
        await ctx.clickBanner("Download a backup");
        await ctx.clickBanner("Set the unfinished save aside");
        assert.equal(ctx.win.confirms.length, 1);
        assert.match(ctx.win.confirms[0], /will be removed from your library.*copy of the unfinished save is kept/s);
        assert.deepEqual(rawOf(ctx.storage), before, "declined: nothing changed");
        answer = true;
        await ctx.clickBanner("Set the unfinished save aside");
        assert.equal(ctx.bannerVisible(), false);
        assert.deepEqual(ctx.cardTitles(), ["Already here"]);
        const [copyKey] = keysWithPrefix(ctx.storage, KEY_PREFIXES.HEARTS_BACKUP);
        assert.equal(ctx.storage.getItem(copyKey), before.hearts, "the journal is kept in a backup");
        assert.equal(ctx.app.store.getState().heartCount, 1, "the earned heart stays");
        assert.ok(ctx.messageTexts().some((t) => /set aside\. A copy of it was kept/.test(t)));
        ctx.storage.onSet = undefined;
        await ctx.addViaForm(DUNE);
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.title), ["Already here", "Dune"]);
    });

    test("setting aside an unrestorable (tampered) journal when its copy can't be made: download first, confirm twice", async () => {
        const { storage } = await brokenJournalStorage();
        storage.onSet = ({ key }) => (key.startsWith(KEY_PREFIXES.HEARTS_BACKUP) ? quotaError() : undefined);
        const ctx = await startOn({ storage });
        assert.match(ctx.bannerText(), /damaged and can't be restored automatically/);
        await ctx.clickBanner("Download a backup");
        await ctx.clickBanner("Set the unfinished save aside");
        assert.ok(ctx.messageTexts().some((t) => /safety copy of an unfinished save couldn't be made, so nothing was changed/.test(t)));
        assert.equal(ctx.bannerButton("Continue without a copy").disabled, true, "not before downloading it");
        const before = rawOf(storage);
        ctx.bannerButton("Continue without a copy").click();
        await settle();
        assert.deepEqual(rawOf(storage), before);
        await ctx.clickBanner("Download the unfinished save");
        assert.equal(ctx.win.downloads.at(-1).text, before.hearts);
        await ctx.clickBanner("Continue without a copy");
        assert.equal(ctx.win.confirms.length, 2);
        assert.equal(ctx.bannerVisible(), false);
        assert.equal(read(storage, KEYS.HEARTS).tx, undefined);
    });
});

describe("reload-required", () => {
    test("a save that didn't finish in this tab: Reload my library recovers the book with one heart", async () => {
        const { storage } = await readyStorage();
        const ctx = await startOn({ storage });
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS) return quotaError();
            if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError();
            return undefined;
        };
        await ctx.addViaForm({ title: "Piranesi", author: "Susanna Clarke", status: "read", rating: "5" });
        assert.equal(ctx.bannerTitle(), "Your library needs to be reloaded");
        assert.match(ctx.bannerText(), /Nothing will be lost/);
        assert.ok(ctx.messageTexts().some((t) => /may not have been fully saved/.test(t)));
        assert.equal(ctx.formValues().title, "Piranesi", "the typing is kept");
        assertReadOnlyUi(ctx);
        storage.onSet = undefined;
        await ctx.clickBanner("Reload my library");
        assert.equal(ctx.bannerVisible(), false);
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        assert.equal(ctx.app.store.getState().heartCount, 1);
    });

    test("another tab's unfinished save blocks saving here until a reload", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        const locks = new FakeLockManager();
        const ctx = await startOn({ storage, locks });
        const other = makeStore(storage, { tabId: "tab-b", locks });
        await other.load();
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS) return quotaError();
            if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError();
            return undefined;
        };
        await other.commit(addBook(READ_BOOK));
        storage.onSet = undefined;
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.bannerTitle(), "Your library needs to be reloaded");
        assert.match(ctx.bannerText(), /another tab hasn't finished saving/);
        await ctx.clickBanner("Reload my library");
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "Piranesi"]);
        assert.equal(ctx.formValues().title, "Dune", "the typing is still there to save again");
        await ctx.submit();
        assert.deepEqual(storedBooks(storage).map((b) => b.title), ["Project Hail Mary", "Piranesi", "Dune"]);
    });

    test("data changed by another tab during a save: the latest version is shown, the typing kept", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        const original = rawOf(storage);
        const other = makeStore(storage, { tabId: "tab-b" });
        await other.load();
        await other.commit(addBook({ ...UNREAD_BOOK, title: "From the other tab" }));
        const otherBooks = storage.getItem(KEYS.BOOKS);
        storage.map.set(KEYS.BOOKS, original.books);
        storage.map.set(KEYS.HEARTS, original.hearts);
        const ctx = await startOn({
            storage,
            storeOptions: { hooks: { beforeCheck: ({ op, step }) => { if (op === "commit" && step === "books") storage.map.set(KEYS.BOOKS, otherBooks); } } }
        });
        await ctx.addViaForm(DUNE);
        assert.ok(ctx.messageTexts().some((t) => /changed in another tab, so this change wasn't saved\. The latest version is shown now/.test(t)));
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "From the other tab"]);
        assert.equal(ctx.formValues().title, "Dune");
        assert.equal(storage.getItem(KEYS.BOOKS), otherBooks, "the other tab's data was not overwritten");
    });

    test("another tab wrote newer-version data: a save is refused and the newer-version banner appears", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        const ctx = await startOn({ storage });
        const newer = { ...read(storage, KEYS.BOOKS), schemaVersion: 3 };
        storage.map.set(KEYS.BOOKS, JSON.stringify(newer));
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.bannerTitle(), "Your library was saved by a newer version");
        assert.equal(storage.getItem(KEYS.BOOKS), JSON.stringify(newer), "untouched");
    });
});

describe("newer version", () => {
    test("nothing shown or changed; Reload the page fetches the new version", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: JSON.stringify({ schemaVersion: 3, books: [{ title: "Future" }] }) } });
        const before = storage.snapshot();
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your library was saved by a newer version");
        assert.deepEqual(ctx.cards(), []);
        assertReadOnlyUi(ctx);
        await ctx.clickBanner("Reload the page");
        assert.equal(ctx.win.reloads, 1);
        assert.deepEqual(storage.snapshot(), before);
    });
});

describe("recovery (the saved library can't be read)", () => {
    const damaged = (extra = {}) => new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged", books: mixedRaw }, ...extra });

    test("download the damaged data, then restore from the earlier version", async () => {
        const storage = damaged();
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "Your saved library couldn't be read");
        assert.match(ctx.bannerText(), /a copy of the damaged data was kept/);
        assert.deepEqual(ctx.bannerButtons(), ["Download the damaged data", "Restore from the earlier version", "Start with an empty library"]);
        assertReadOnlyUi(ctx);
        await ctx.clickBanner("Download the damaged data");
        assert.equal(ctx.win.downloads.at(-1).text, "{damaged");
        await ctx.clickBanner("Restore from the earlier version");
        assert.match(ctx.win.confirms.at(-1), /Rebuild your library/);
        assert.equal(ctx.bannerVisible(), false);
        assert.equal(ctx.cards().length, 17);
        assert.equal(storage.getItem(keysWithPrefix(storage, KEY_PREFIXES.CORRUPT_BOOKS)[0]), "{damaged");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("start fresh: confirmation required; declined changes nothing", async () => {
        let answer = false;
        const storage = damaged();
        const ctx = await startOn({ storage, confirm: () => answer });
        await ctx.clickBanner("Start with an empty library");
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged");
        answer = true;
        await ctx.clickBanner("Start with an empty library");
        assert.equal(ctx.bannerVisible(), false);
        assert.ok(ctx.messageTexts().includes("Your library is starting fresh."));
        assert.deepEqual(storedBooks(storage), []);
        assert.equal(storage.getItem(keysWithPrefix(storage, KEY_PREFIXES.CORRUPT_BOOKS)[0]), "{damaged");
        assertLegacyUntouched(storage, mixedRaw);
    });

    test("restore with no earlier-version data: explained, still in recovery", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged" } });
        const ctx = await startOn({ storage });
        await ctx.clickBanner("Restore from the earlier version");
        assert.ok(ctx.messageTexts().some((t) => /no library from the earlier version/.test(t)));
        assert.equal(ctx.app.store.getState().status, "recovery");
    });

    test("no safety copy possible: download it, then continue without a copy (confirmed twice)", async () => {
        const storage = damaged({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.CORRUPT_BOOKS) ? quotaError() : undefined) });
        const ctx = await startOn({ storage });
        assert.match(ctx.bannerText(), /safety copy couldn't be made/);
        await ctx.clickBanner("Start with an empty library");
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged", "refused: nothing replaced");
        assert.ok(ctx.messageTexts().some((t) => /safety copy of the damaged data couldn't be made/.test(t)));
        assert.equal(ctx.bannerButton("Continue without a copy").disabled, true);
        await ctx.clickBanner("Download the damaged data");
        assert.equal(ctx.win.downloads.at(-1).text, "{damaged");
        assert.equal(ctx.bannerButton("Continue without a copy").disabled, false);
        await ctx.clickBanner("Continue without a copy");
        assert.match(ctx.win.confirms.at(-1), /Only the file you just downloaded/);
        assert.equal(ctx.bannerVisible(), false);
        assert.deepEqual(storedBooks(storage), []);
    });

    test("the flow can be cancelled", async () => {
        const storage = damaged({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.CORRUPT_BOOKS) ? quotaError() : undefined) });
        const ctx = await startOn({ storage });
        await ctx.clickBanner("Restore from the earlier version");
        assert.ok(ctx.bannerButton("Cancel"));
        assert.deepEqual(ctx.bannerButtons(), ["Download the damaged data", "Continue without a copy", "Cancel"], "only the step's buttons");
        await ctx.clickBanner("Cancel");
        assert.equal(ctx.bannerButton("Continue without a copy"), null);
        assert.deepEqual(ctx.bannerButtons(), ["Download the damaged data", "Restore from the earlier version", "Start with an empty library"]);
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged");
    });

    async function journalWithDamagedLibrary(onSet) {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        const hearts = read(storage, KEYS.HEARTS);
        const book = read(storage, KEYS.BOOKS).books[0];
        hearts.tx = { id: "tx-old", awarded: [], at: "2026-12-20T18:00:00.000Z", books: [{ book: { ...book, id: "kept-1", title: "In the journal" }, created: true }] };
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        storage.map.set(KEYS.BOOKS, "{damaged");
        storage.onSet = onSet;
        return storage;
    }

    test("journal-preserved: an unfinished save is copied before starting fresh, and that is reported", async () => {
        const storage = await journalWithDamagedLibrary(undefined);
        const heartsBefore = storage.getItem(KEYS.HEARTS);
        const ctx = await startOn({ storage });
        await ctx.clickBanner("Start with an empty library");
        assert.equal(ctx.bannerVisible(), false);
        assert.ok(ctx.messageTexts().some((t) => /never finished was copied to a backup/.test(t)));
        const [copy] = keysWithPrefix(storage, KEY_PREFIXES.HEARTS_BACKUP);
        assert.equal(storage.getItem(copy), heartsBefore);
    });

    test("journal-copy-not-saved: refused; download the unfinished save, then continue without a copy", async () => {
        const storage = await journalWithDamagedLibrary(({ key }) => (key.startsWith(KEY_PREFIXES.HEARTS_BACKUP) ? quotaError() : undefined));
        const heartsBefore = storage.getItem(KEYS.HEARTS);
        const ctx = await startOn({ storage });
        await ctx.clickBanner("Start with an empty library");
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged", "refused: nothing replaced");
        assert.ok(ctx.messageTexts().some((t) => /safety copy of an unfinished save couldn't be made/.test(t)));
        await ctx.clickBanner("Download the unfinished save");
        assert.equal(ctx.win.downloads.at(-1).text, heartsBefore);
        await ctx.clickBanner("Continue without a copy");
        assert.equal(ctx.bannerVisible(), false);
        assert.deepEqual(storedBooks(storage), []);
    });
});

describe("unavailable storage and memory-only sessions (D11)", () => {
    test("storage can't be opened: explained; Continue without saving is labeled and confirmed", async () => {
        let answer = false;
        const ctx = await startOn({ storageThrows: () => securityError(), confirm: () => answer });
        assert.equal(ctx.bannerTitle(), "This browser's storage can't be opened");
        await ctx.clickBanner("Continue without saving");
        assert.match(ctx.win.confirms[0], /kept only until this page is closed/);
        assert.equal(ctx.app.store.getState().mode, "persistent", "declined");
        answer = true;
        await ctx.clickBanner("Continue without saving");
        assert.equal(ctx.app.store.getState().mode, "memory");
        assert.equal(ctx.bannerTitle(), "Changes aren't being saved");
        assert.equal(ctx.$("bookFieldset").disabled, false);
        await ctx.addViaForm({ title: "Piranesi", author: "Susanna Clarke", status: "read", rating: "5" });
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        assert.equal(ctx.app.store.getState().heartCount, 1);
        await ctx.clickBanner("Download a backup");
        assert.match(ctx.win.downloads.at(-1).text, /Piranesi/);
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"], "a storage event never resets a memory session");
    });

    test("writes refused with stored books: they are shown, and the memory session starts from all of them", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK, READ_BOOK] });
        storage.onSet = () => securityError();
        const before = rawOf(storage);
        const ctx = await startOn({ storage });
        assert.equal(ctx.bannerTitle(), "This browser isn't allowing Lily's Library to save");
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "Piranesi"]);
        await ctx.clickBanner("Continue without saving");
        await ctx.addViaForm(DUNE);
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "Piranesi", "Dune"]);
        assert.deepEqual(rawOf(storage), before, "nothing stored");
    });

    test("writes refused during a save: the latest stored data (another tab's too) is reloaded before a memory session", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        const locks = new FakeLockManager();
        const ctx = await startOn({ storage, locks });
        const other = makeStore(storage, { tabId: "tab-b", locks });
        await other.load();
        await other.commit(addBook({ ...UNREAD_BOOK, title: "Added in another tab" }));
        storage.onSet = () => securityError();
        await ctx.addViaForm(DUNE);
        assert.ok(ctx.messageTexts().some((t) => /stopped allowing saves/.test(t)));
        assert.equal(ctx.bannerTitle(), "This browser isn't allowing Lily's Library to save");
        await ctx.clickBanner("Continue without saving");
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "Added in another tab"]);
        assert.equal(ctx.formValues().title, "Dune", "the typing is kept, ready to add in memory");
        await ctx.submit();
        assert.deepEqual(ctx.cardTitles(), ["Project Hail Mary", "Added in another tab", "Dune"]);
    });
});

describe("messages", () => {
    test("dismissible; not repeated when the library reloads", async () => {
        const storage = new MemoryStorage({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.PROBE) ? quotaError() : undefined) });
        const ctx = await startOn({ storage });
        const full = () => ctx.messageTexts().filter((t) => /may be nearly full/.test(t));
        assert.equal(full().length, 1);
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.equal(full().length, 1, "not repeated");
        const dismiss = ctx.$("messages").query({ attr: ["data-action", "dismiss"] }).at(-1);
        dismiss.click();
        await settle();
        assert.equal(full().length, 0);
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.equal(full().length, 0, "a dismissed message stays dismissed after a reload");
    });

    test("'Download a backup' inside a message downloads the export", async () => {
        const storage = new MemoryStorage({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.PROBE) ? quotaError() : undefined) });
        const ctx = await startOn({ storage });
        const button = ctx.$("messages").query({ tag: "button" }).find((b) => b.textContent === "Download a backup");
        button.click();
        await settle();
        const exported = JSON.parse(ctx.win.downloads.at(-1).text);
        assert.equal(exported.app, "lilys-library");
        assert.match(ctx.announced(), /^Your file lilys-library-backup-\d{4}-\d{2}-\d{2}\.json is ready\. Check your downloads\.$/);
    });
});

test("the app uses the Web Locks API when the browser has it, the lease otherwise", async () => {
    const withLocks = await startOn();
    assert.equal(withLocks.app.store.getState().lockMode, "web-locks");
    const without = await startOn({ locks: null });
    assert.equal(without.app.store.getState().lockMode, "lease");
});

test("frozen snapshots: the app never mutates store data (all flows above run frozen too)", async () => {
    const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
    const win = fakeWindow({ storage });
    const app = startApp(win, { store: { now: tickingClock(), generateId: counterIds("z"), sleep: instantSleep } });
    freezeSnapshots(app.store);
    await app.ready;
    const ctx = domHelpers(win.document);
    const [id] = ctx.cardIds();
    await ctx.clickCard(id, "favorite");
    await ctx.clickCard(id, "edit");
    ctx.fill({ title: "Renamed" });
    await ctx.submit();
    assert.equal(storedBooks(storage)[0].title, "Renamed");
    assert.ok(Object.isFrozen(app.store.getState().library.books[0]));
});

describe("controller guards (behind the disabled buttons)", () => {
    test("'Continue without a copy' is refused before the data was downloaded, even if called directly", async () => {
        const storage = new MemoryStorage({
            data: { [KEYS.BOOKS]: "{damaged" },
            onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.CORRUPT_BOOKS) ? quotaError() : undefined)
        });
        const ctx = await startOn({ storage });
        await ctx.clickBanner("Start with an empty library");
        assert.equal(ctx.app.controller.getState().flow.downloaded, false);
        await ctx.app.controller.handleAction("flow-continue");
        await settle();
        assert.equal(storage.getItem(KEYS.BOOKS), "{damaged", "nothing replaced");
        assert.equal(ctx.app.store.getState().status, "recovery");
    });

    test("two submits in a row (called directly) add the book once", async () => {
        const ctx = await startOn();
        const values = { title: "Dune", author: "Frank Herbert", series: "", genre: "", status: "unread", rating: "", lastRead: "" };
        const first = ctx.app.controller.submitForm(values);
        const second = ctx.app.controller.submitForm(values);
        await Promise.all([first, second]);
        assert.equal(storedBooks(ctx.storage).length, 1);
    });

    test("card actions are refused while the library is read-only, even if called directly", async () => {
        const { storage } = await readyStorage({ books: [UNREAD_BOOK] });
        storage.map.set(KEYS.LEASE, heldLease());
        const ctx = await startOn({ storage, locks: null });
        const before = rawOf(storage);
        const [id] = ctx.cardIds();
        for (const action of ["favorite", "edit", "delete"]) await ctx.app.controller.handleAction(action, { id });
        await ctx.app.controller.submitForm({ title: "X", author: "Y", status: "unread" });
        assert.deepEqual(rawOf(storage), before);
        assert.equal(ctx.win.confirms.length, 0);
        assert.equal(ctx.formValues().title, "", "the edit form was not filled");
    });
});
