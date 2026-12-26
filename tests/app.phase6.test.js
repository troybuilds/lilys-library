// Phase 6 on the real page: Lily's Heart Jar. The count is the store's; a
// celebration plays only for hearts a successful save reports in `awarded`,
// exactly once, and never on loads, reloads, imports or other tabs' changes.
// Every store snapshot is deep-frozen.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { addBook } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager, quotaError, securityError, instantSleep } from "./support/memoryStorage.js";
import { makeStore, read, READ_BOOK, UNREAD_BOOK } from "./support/storeHelpers.js";
import { startOn, readyStorage, settle } from "./support/appHelpers.js";
import { fireEvent, fakeWindow, indexDocument } from "./support/fakeDom.js";
import { startApp } from "../js/app.js";
import { createDomView } from "../js/render.js";
import { buildViewModel } from "../js/view.js";
import { frozenCopy } from "./helpers.js";
import { exportedBackup, LEGACY_RAW } from "./support/backupHelpers.js";

after(() => assertNoLegacyViolations());

const PERSUASION = { title: "Persuasion", author: "Jane Austen", status: "read", rating: "4" };
const EMMA = { title: "Emma", author: "Jane Austen", status: "unread" };
const DUNE = { title: "Dune", author: "Frank Herbert", status: "read", rating: "5" };
const classOf = (node) => node.getAttribute("class") ?? "";
const fakeFile = (text, name = "lilys-library-backup-2026-12-24.json") => ({ name, size: text.length, text: async () => text });

async function page(options = {}) {
    const ctx = await startOn(options);
    const $ = ctx.$;
    const jar = {
        visible: () => !$("heartJar").hidden,
        count: () => $("heartCount").textContent,
        storeCount: () => ctx.app.store.getState().heartCount,
        empty: () => ($("heartJarEmpty").hidden ? "" : $("heartJarEmpty").textContent),
        caption: () => $("heartJarCaption").textContent,
        hearts: () => $("jarHearts").findAll((n) => /\bjar-heart\b/.test(classOf(n))),
        newHearts: () => $("jarHearts").findAll((n) => /\bheart-new\b/.test(classOf(n))),
        glows: () => $("jarHearts").findAll((n) => /\bjar-celebrate\b/.test(classOf(n))),
        more: () => ($("jarMore").hidden ? "" : $("jarMore").textContent),
        announced: () => $("heartAnnouncer").textContent,
        /** The animated elements now on the page (a finished animation's class stays until a rebuild). */
        animated: () => $("jarHearts").findAll((n) => /\b(?:heart-new|jar-celebrate)\b/.test(classOf(n))),
        /** True when the jar's hearts were rebuilt since the last call. */
        rebuilt: (() => {
            let seen = $("jarHearts").children;
            return () => {
                const now = $("jarHearts").children;
                const changed = now.length !== seen.length || now.some((n, i) => n !== seen[i]);
                seen = now;
                return changed;
            };
        })()
    };
    async function editTo(id, values) {
        await ctx.clickCard(id, "edit");
        ctx.fill(values);
        await ctx.submit();
    }
    async function importText(text) {
        ctx.$("importFileInput").files = [fakeFile(text)];
        fireEvent(ctx.$("importFileInput"), "change");
        await settle();
        await ctx.clickRegionButton("importPanel", "Replace my library");
    }
    // Marks what is on screen now, so assertNoCelebration can tell whether
    // anything new started to animate or was announced since.
    let marked = new Set();
    function mark() {
        marked = new Set(jar.animated());
        $("heartAnnouncer").textContent = "";
        jar.rebuilt();
    }
    mark();
    return { ...ctx, jar, editTo, importText, mark, marked: () => marked };
}

/** Asserts that nothing started to animate and nothing was announced since ctx.mark(). */
function assertNoCelebration(ctx, why) {
    const fresh = ctx.jar.animated().filter((n) => !ctx.marked().has(n));
    assert.equal(fresh.length, 0, `${why}: no heart drops in and the jar does not glow`);
    assert.equal(ctx.jar.announced(), "", `${why}: nothing announced`);
}

describe("the jar on the page", () => {
    test("first run: an empty jar with its caption and the empty message", async () => {
        const ctx = await page();
        assert.equal(ctx.jar.visible(), true);
        assert.equal(ctx.$("heartJarHeading").textContent, "Lily's Heart Jar");
        assert.equal(ctx.jar.count(), "0 hearts");
        assert.equal(ctx.jar.caption(), "Every eligible book earns a heart. Hearts stay forever.");
        assert.match(ctx.jar.empty(), /^Your jar is waiting for its first heart\./);
        assert.equal(ctx.jar.hearts().length, 0);
        assert.equal(ctx.jar.more(), "");
        assertNoCelebration(ctx, "first run");
    });

    test("the picture is decorative; the count is text; announcements use their own polite region", async () => {
        const ctx = await page();
        assert.equal(ctx.$("jarVisual").getAttribute("aria-hidden"), "true");
        assert.equal(ctx.$("heartAnnouncer").getAttribute("aria-live"), "polite");
        assert.notEqual(ctx.$("heartAnnouncer"), ctx.$("announcer"));
        assert.equal(ctx.$("heartJar").getAttribute("aria-labelledby"), "heartJarHeading");
    });

    test("stored hearts are shown on load without a celebration", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK, { ...READ_BOOK, title: "Second" }, UNREAD_BOOK] });
        const ctx = await page({ storage });
        assert.equal(ctx.jar.count(), "2 hearts");
        assert.equal(ctx.jar.hearts().length, 2);
        assert.equal(ctx.jar.empty(), "");
        assertNoCelebration(ctx, "load");
    });

    test(`more than 50 hearts: 50 drawn, then "+N more"`, async () => {
        const books = Array.from({ length: 53 }, (_, i) => ({ title: `Book ${i + 1}`, author: "A", status: "read", rating: 4 }));
        const { storage } = await readyStorage({ books });
        const ctx = await page({ storage });
        assert.equal(ctx.jar.count(), "53 hearts");
        assert.equal(ctx.jar.hearts().length, 50);
        assert.equal(ctx.jar.more(), "+3 more");
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.jar.count(), "54 hearts");
        assert.equal(ctx.jar.hearts().length, 50);
        assert.equal(ctx.jar.more(), "+4 more");
        assert.equal(ctx.jar.newHearts().length, 1, "the newest drawn heart drops in");
        assert.match(ctx.jar.announced(), /now holds 54 hearts/);
    });
});

describe("earning hearts (the store decides; the jar celebrates)", () => {
    test("adding a Read book: +1 heart, one heart drops in, the jar glows, and it is announced", async () => {
        const ctx = await page();
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.jar.storeCount(), 1);
        assert.equal(ctx.jar.count(), "1 heart");
        assert.equal(ctx.jar.empty(), "");
        assert.equal(ctx.jar.hearts().length, 1);
        assert.equal(ctx.jar.newHearts().length, 1);
        assert.equal(ctx.jar.newHearts()[0].getAttribute("data-drop"), "0");
        assert.equal(ctx.jar.glows().length, 1);
        assert.equal(ctx.jar.announced(), "You earned a heart! Your jar now holds 1 heart.");
        assert.equal(ctx.announced(), "Added “Dune”.", "the save's own announcement is unchanged");
    });

    test("adding an Unread book: no heart and no celebration", async () => {
        const ctx = await page();
        await ctx.addViaForm(EMMA);
        assert.equal(ctx.jar.count(), "0 hearts");
        assertNoCelebration(ctx, "unread");
    });

    test("an Unread book saved as Read: +1; reading it again earns nothing", async () => {
        const ctx = await page();
        await ctx.addViaForm(EMMA);
        const id = ctx.cardIds()[0];
        await ctx.editTo(id, { status: "read", rating: "5" });
        assert.equal(ctx.jar.count(), "1 heart");
        assert.equal(ctx.jar.announced(), "You earned a heart! Your jar now holds 1 heart.");
        assert.equal(ctx.jar.newHearts().length, 1);
        ctx.mark();
        await ctx.editTo(id, { status: "unread", rating: "" });
        await ctx.editTo(id, { status: "read", rating: "4" });
        assert.equal(ctx.jar.count(), "1 heart", "rereads earn nothing");
        assertNoCelebration(ctx, "reread");
    });

    test("favoriting and deleting keep every heart, without a celebration", async () => {
        const ctx = await page();
        await ctx.addViaForm(DUNE);
        const id = ctx.cardIds()[0];
        ctx.mark();
        await ctx.clickCard(id, "favorite");
        assert.equal(ctx.jar.count(), "1 heart");
        assertNoCelebration(ctx, "favorite");
        await ctx.clickCard(id, "delete");
        assert.deepEqual(ctx.cardIds(), []);
        assert.equal(ctx.jar.count(), "1 heart", "hearts stay forever");
        assert.equal(ctx.jar.hearts().length, 1);
        assert.equal(ctx.jar.empty(), "");
        assertNoCelebration(ctx, "delete");
    });

    test("an invalid form earns nothing", async () => {
        const ctx = await page();
        await ctx.addViaForm({ title: "", author: "", status: "read" });
        assert.equal(ctx.jar.count(), "0 hearts");
        assertNoCelebration(ctx, "invalid");
    });

    test("a memory-only session: the award is shown and celebrated", async () => {
        const ctx = await page({ storageThrows: () => securityError() });
        assert.equal(ctx.jar.visible(), true, "storage unavailable: the jar is shown");
        await ctx.clickBanner("Continue without saving");
        assert.equal(ctx.app.store.getState().mode, "memory");
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.jar.count(), "1 heart");
        assert.equal(ctx.jar.announced(), "You earned a heart! Your jar now holds 1 heart.");
        assert.equal(ctx.jar.newHearts().length, 1);
    });
});

describe("several hearts in one save", () => {
    // The store awards at most one heart per save today; the jar handles any
    // number the store reports. The real store's result and snapshot are
    // extended here to report two extra hearts.
    async function multiPage() {
        const ctx = await page();
        const store = ctx.app.store;
        const commit = store.commit;
        const getState = store.getState;
        let extra = 0;
        store.commit = async (...args) => {
            const result = await commit(...args);
            if (!result.ok || result.awarded.length === 0) return result;
            extra += 2;
            return { ...result, awarded: [...result.awarded, `extra-${extra - 1}`, `extra-${extra}`] };
        };
        store.getState = () => {
            const snapshot = getState();
            return { ...snapshot, heartCount: snapshot.heartCount + extra };
        };
        return ctx;
    }

    test("all of them drop in (staggered), counted and announced once", async () => {
        const ctx = await multiPage();
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.jar.count(), "3 hearts");
        assert.equal(ctx.jar.hearts().length, 3);
        assert.deepEqual(ctx.jar.newHearts().map((n) => n.getAttribute("data-drop")), ["0", "1", "2"]);
        assert.equal(ctx.jar.glows().length, 1);
        assert.equal(ctx.jar.announced(), "You earned 3 hearts! Your jar now holds 3 hearts.");
    });

    test("only the newest hearts drop in; earlier ones stay still", async () => {
        const ctx = await multiPage();
        await ctx.addViaForm(DUNE);
        await ctx.addViaForm(PERSUASION);
        assert.equal(ctx.jar.count(), "6 hearts");
        const hearts = ctx.jar.hearts();
        assert.deepEqual(hearts.map((n) => /heart-new/.test(classOf(n))), [false, false, false, true, true, true]);
        assert.equal(ctx.jar.announced(), "You earned 3 hearts! Your jar now holds 6 hearts.");
    });

    test("the stagger stops at the fifth heart", async () => {
        const ctx = await page();
        const store = ctx.app.store;
        const commit = store.commit;
        const getState = store.getState;
        let extra = 0;
        store.commit = async (...args) => {
            const result = await commit(...args);
            if (result.awarded?.length) extra = 6;
            return result.awarded?.length ? { ...result, awarded: [...result.awarded, ...Array.from({ length: 6 }, (_, i) => `x${i}`)] } : result;
        };
        store.getState = () => ({ ...getState(), heartCount: getState().heartCount + extra });
        await ctx.addViaForm(DUNE);
        assert.deepEqual(ctx.jar.newHearts().map((n) => n.getAttribute("data-drop")), ["0", "1", "2", "3", "4", "4", "4"]);
        assert.equal(ctx.jar.announced(), "You earned 7 hearts! Your jar now holds 7 hearts.");
    });
});

describe("a celebration is never replayed", () => {
    test("unrelated renders leave the jar alone (no rebuild, no new announcement)", async () => {
        const ctx = await page();
        await ctx.addViaForm(DUNE);
        await ctx.addViaForm(EMMA);
        ctx.mark();
        await ctx.typeSearch("dune");
        await ctx.clickFilter("read");
        await ctx.clickFilter("all");
        await ctx.typeSearch("");
        await ctx.clickCard(ctx.cardIds()[0], "edit");
        ctx.$("cancelButton").click();
        await settle();
        ctx.$("exportButton").click();
        await settle();
        assert.equal(ctx.jar.rebuilt(), false, "the hearts were not rebuilt");
        assert.equal(ctx.jar.announced(), "", "nothing announced again");
    });

    test("a later save that earns nothing does not replay the celebration", async () => {
        const ctx = await page();
        await ctx.addViaForm(DUNE);
        assert.equal(ctx.jar.newHearts().length, 1);
        ctx.mark();
        await ctx.addViaForm(EMMA);
        assert.equal(ctx.jar.count(), "1 heart");
        assert.equal(ctx.jar.rebuilt(), false, "no rebuild: the first heart keeps its finished animation");
        assert.equal(ctx.jar.announced(), "");
    });

    test("another tab's new heart: the count updates silently, and the old celebration is not replayed", async () => {
        const { storage } = await readyStorage();
        const locks = new FakeLockManager();
        const ctx = await page({ storage, locks });
        await ctx.addViaForm(DUNE);
        ctx.mark();
        const other = makeStore(storage, { tabId: "tab-b", locks });
        await other.load();
        assert.equal((await other.commit(addBook(READ_BOOK))).awarded.length, 1);
        ctx.win.fireStorage(KEYS.HEARTS);
        await settle();
        assert.equal(ctx.jar.count(), "2 hearts");
        assert.equal(ctx.jar.hearts().length, 2);
        assertNoCelebration(ctx, "another tab");
    });

    test("a reload of the library does not replay it", async () => {
        const ctx = await page();
        await ctx.addViaForm(DUNE);
        ctx.mark();
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.equal(ctx.jar.count(), "1 heart");
        assert.equal(ctx.jar.announced(), "");
    });

    test("the renderer: a celebration plays once, even across hidden states, and never late", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        const $ = (id) => doc.getElementById(id);
        const dropping = () => $("jarHearts").findAll((n) => /heart-new/.test(classOf(n))).length;
        const vm = (status, heartCount, celebration = null) => buildViewModel(frozenCopy({
            snapshot: { status, mode: "persistent", library: { books: [] }, notices: [], recovery: null, memorySessionAvailable: false, unfinishedSave: null, heartCount },
            query: "", filter: "all", editing: null, formErrors: {}, messages: [], saving: false, flow: null, backupDownloaded: false,
            celebration, today: "2026-12-20"
        }));
        view.render(vm("ready", 1, { token: 1, earned: 1 }));
        assert.equal(dropping(), 1);
        assert.match($("heartAnnouncer").textContent, /You earned a heart/);
        $("heartAnnouncer").textContent = "";
        const first = $("jarHearts").children[0];
        view.render(vm("ready", 1, { token: 1, earned: 1 }));
        assert.equal($("jarHearts").children[0], first, "same token: no rebuild");
        view.render(vm("busy", 1, { token: 1, earned: 1 }));
        assert.equal($("heartJar").hidden, true);
        view.render(vm("ready", 1, { token: 1, earned: 1 }));
        assert.equal($("heartJar").hidden, false);
        assert.equal($("jarHearts").children[0], first, "shown again: not replayed");
        assert.equal($("heartAnnouncer").textContent, "");
        // A celebration that arrives while the jar is hidden is never played later.
        view.render(vm("recovery", 2, { token: 2, earned: 1 }));
        assert.equal($("heartAnnouncer").textContent, "");
        view.render(vm("ready", 2, { token: 2, earned: 1 }));
        assert.equal($("jarHearts").findAll((n) => /jar-heart/.test(classOf(n))).length, 2);
        assert.equal(dropping(), 0);
        assert.equal($("heartAnnouncer").textContent, "");
        // A new token celebrates again.
        view.render(vm("ready", 3, { token: 3, earned: 1 }));
        assert.equal(dropping(), 1);
        assert.match($("heartAnnouncer").textContent, /now holds 3 hearts/);
    });
});

describe("hearts the store reports without a save earning them", () => {
    test("v1 books migrated as Read earn no hearts", async () => {
        const ctx = await page({ storage: new MemoryStorage({ data: { books: LEGACY_RAW } }) });
        assert.deepEqual(ctx.cardTitles(), ["Old Favourite"]);
        assert.equal(ctx.jar.count(), "0 hearts");
        assert.match(ctx.jar.empty(), /first heart/);
        assertNoCelebration(ctx, "migration");
    });

    test("importing a backup: the hearts are combined, with no celebration", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.addViaForm(PERSUASION);
        assert.equal(ctx.jar.count(), "1 heart");
        ctx.mark();
        await ctx.importText(backup.text);
        assert.deepEqual(ctx.cardIds(), backup.data.library.books.map((b) => b.id), "precondition: restored");
        assert.equal(ctx.jar.storeCount(), 2, "Persuasion's heart plus the backup's");
        assert.equal(ctx.jar.count(), "2 hearts");
        assert.equal(ctx.jar.rebuilt(), true);
        assertNoCelebration(ctx, "import");
    });

    test("a heart recovered at load is shown, not celebrated", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        const hearts = read(storage, KEYS.HEARTS);
        delete hearts.awarded[Object.keys(hearts.awarded)[0]];
        storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
        const ctx = await page({ storage });
        assert.ok(ctx.app.store.getState().notices.some((n) => n.code === "hearts-recovered"), "precondition: recovered");
        assert.equal(ctx.jar.count(), "1 heart");
        assertNoCelebration(ctx, "recovered");
    });

    test("a save that did not finish: its heart is kept in the count but not celebrated", async () => {
        const { storage } = await readyStorage();
        const ctx = await page({ storage });
        let heartsWrites = 0;
        storage.onSet = ({ key }) => {
            if (key === KEYS.BOOKS) return quotaError();
            if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError();
            return undefined;
        };
        await ctx.addViaForm(DUNE);
        storage.onSet = undefined;
        assert.equal(ctx.bannerTitle(), "Your library needs to be reloaded", "precondition: unfinished save");
        assert.equal(ctx.jar.storeCount(), 1);
        assert.equal(ctx.jar.count(), "1 heart");
        assertNoCelebration(ctx, "unfinished save");
        await ctx.clickBanner("Reload my library");
        assert.equal(ctx.jar.count(), "1 heart", "exactly one heart after the reload");
        assertNoCelebration(ctx, "after the reload");
    });

    test("a save refused for lack of space: nothing earned, nothing celebrated", async () => {
        const { storage } = await readyStorage();
        const ctx = await page({ storage });
        storage.onSet = () => quotaError();
        await ctx.addViaForm(DUNE);
        storage.onSet = undefined;
        assert.equal(ctx.jar.storeCount(), 0);
        assert.equal(ctx.jar.count(), "0 hearts");
        assertNoCelebration(ctx, "refused save");
    });
});

describe("when the jar is hidden", () => {
    test("newer-version data: hidden", async () => {
        const storage = new MemoryStorage({ data: { [KEYS.BOOKS]: JSON.stringify({ schemaVersion: 3, books: [] }) } });
        const ctx = await page({ storage });
        assert.equal(ctx.bannerTitle(), "Your library was saved by a newer version");
        assert.equal(ctx.jar.visible(), false);
    });

    test("recovery: hidden", async () => {
        const ctx = await page({ storage: new MemoryStorage({ data: { [KEYS.BOOKS]: "{damaged" } }) });
        assert.equal(ctx.app.store.getState().status, "recovery");
        assert.equal(ctx.jar.visible(), false);
    });

    test("loading: hidden until the library is open", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        const win = fakeWindow({ storage });
        const app = startApp(win, { store: { sleep: instantSleep } });
        assert.equal(win.document.getElementById("heartJar").hidden, true, "while opening");
        await app.ready;
        await settle();
        assert.equal(win.document.getElementById("heartJar").hidden, false);
        assert.equal(win.document.getElementById("heartCount").textContent, "1 heart");
    });

    test("busy (another tab holds the library before anything is stored): hidden; shown after Try again", async () => {
        const storage = new MemoryStorage();
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "other-tab", token: "t", expires: Date.parse("2030-01-01") }));
        const ctx = await page({ storage, locks: null });
        assert.equal(ctx.app.store.getState().status, "busy");
        assert.equal(ctx.jar.visible(), false);
        storage.map.delete(KEYS.LEASE);
        await ctx.clickBanner("Try again");
        assert.equal(ctx.jar.visible(), true);
        assert.equal(ctx.jar.count(), "0 hearts");
    });

    test("read-only (another tab is busy): shown, with the count", async () => {
        const { storage } = await readyStorage({ books: [READ_BOOK] });
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "other-tab", token: "t", expires: Date.parse("2030-01-01") }));
        const ctx = await page({ storage, locks: null });
        assert.equal(ctx.bannerTitle(), "Your library is busy in another tab");
        assert.equal(ctx.jar.visible(), true);
        assert.equal(ctx.jar.count(), "1 heart");
    });
});
