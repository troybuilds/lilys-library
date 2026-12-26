// The whole app (app.js -> controller -> store -> render) on the real
// index.html: every v1 feature, by stable book ID. Every store snapshot the
// app sees is deep-frozen, so any mutation of store data would throw.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { editBook } from "../js/library.js";
import { assertNoLegacyViolations, MemoryStorage, FakeLockManager } from "./support/memoryStorage.js";
import { makeStore, assertLegacyUntouched } from "./support/storeHelpers.js";
import { startOn, readyStorage, storedBooks, settle } from "./support/appHelpers.js";
import { fixture } from "./helpers.js";

after(() => assertNoLegacyViolations());

const PIRANESI = { title: "Piranesi", author: "Susanna Clarke", series: "", genre: "Fantasy", status: "read", rating: "5", lastRead: "2026-05-09" };
const DUNE = { title: "Dune", author: "Frank Herbert", series: "Dune Chronicles", genre: "Sci-Fi", status: "unread", rating: "", lastRead: "" };

describe("first start", () => {
    test("empty library, welcome message, no status banner, form enabled", async () => {
        const { storage, bannerVisible, messageTexts, resultsText, $ } = await startOn();
        assert.equal(bannerVisible(), false);
        assert.deepEqual(messageTexts(), ["Welcome to your library! Add your first book to get started."]);
        assert.equal(resultsText(), "Your library is empty.");
        assert.equal($("bookFieldset").disabled, false);
        assert.deepEqual(storedBooks(storage), []);
        assert.equal(storage.getItem("books"), null, "the v1 key is never created");
    });

    test("v1 data is migrated and shown; the v1 key is untouched", async () => {
        const raw = JSON.stringify(fixture("mixed-history.json").data);
        const storage = new MemoryStorage({ data: { books: raw } });
        const { cards, messageTexts, cardDetails, cardIds } = await startOn({ storage });
        assert.equal(cards().length, 17);
        assert.deepEqual(messageTexts(), [
            "A copy of your library from the earlier version was kept in this browser.",
            "Your library was upgraded to the new version. 17 books were brought over."
        ]);
        assert.deepEqual(cardIds(), storedBooks(storage).map((b) => b.id), "cards use the stored IDs, in order");
        const first = storedBooks(storage)[0];
        assert.equal(cardDetails(first.id).Author, first.author || "Unknown author");
        assert.equal(cardDetails(first.id)["Read Status"], first.status === "read" ? "Read" : "Unread");
        assertLegacyUntouched(storage, raw);
    });
});

describe("adding books", () => {
    test("every field is saved and shown; the form resets and the addition is announced", async () => {
        const { storage, addViaForm, cardIds, cardDetails, cardTitles, formValues, announced, $ } = await startOn();
        await addViaForm(PIRANESI);
        const [stored] = storedBooks(storage);
        assert.deepEqual(
            [stored.title, stored.author, stored.series, stored.genre, stored.status, stored.rating, stored.lastRead, stored.favorite],
            ["Piranesi", "Susanna Clarke", "", "Fantasy", "read", 5, "2026-05-09", false]
        );
        assert.deepEqual(cardIds(), [stored.id]);
        assert.deepEqual(cardTitles(), ["Piranesi"]);
        assert.deepEqual(cardDetails(stored.id), {
            Author: "Susanna Clarke", Series: "Standalone", Genre: "Fantasy", "Read Status": "Read",
            "⭐ Rating": "5/5", "📅 Last Read": "May 9, 2026"
        });
        assert.deepEqual(formValues(), { title: "", author: "", series: "", genre: "", status: "unread", rating: "", lastRead: "" });
        assert.equal(announced(), "Added “Piranesi”.");
        assert.equal($("addBookButton").textContent, "Add Book");
    });

    test("books are listed in the order added; series and genre shown", async () => {
        const { addViaForm, cardTitles, cardDetails, cardIds } = await startOn();
        await addViaForm(PIRANESI);
        await addViaForm(DUNE);
        assert.deepEqual(cardTitles(), ["Piranesi", "Dune"]);
        const dune = cardDetails(cardIds()[1]);
        assert.deepEqual([dune.Series, dune.Genre, dune["Read Status"], dune["⭐ Rating"], dune["📅 Last Read"]], ["Dune Chronicles", "Sci-Fi", "Unread", "Not rated", "Not Recorded"]);
    });

    test("a rating is optional for Unread books and required for Read books", async () => {
        const { storage, addViaForm, fieldError, formValues } = await startOn();
        await addViaForm({ ...PIRANESI, rating: "" });
        assert.match(fieldError("rating"), /Please choose a rating from 1 to 5/);
        assert.deepEqual(storedBooks(storage), [], "nothing saved");
        assert.equal(formValues().title, "Piranesi", "typed values are kept");
        await addViaForm({ ...DUNE });
        assert.equal(storedBooks(storage).length, 1);
        assert.equal(storedBooks(storage)[0].rating, null);
    });

    test("validation errors are shown by field, with focus on the first", async () => {
        const { storage, addViaForm, fieldError, doc, $ } = await startOn();
        await addViaForm({ title: "  ", author: "", status: "read", rating: "6", lastRead: "2999-01-01" });
        assert.equal(fieldError("title"), "Please enter a title.");
        assert.equal(fieldError("author"), "Please enter an author.");
        assert.match(fieldError("rating"), /whole number from 1 to 5/);
        assert.match(fieldError("lastRead"), /can't be in the future/);
        assert.equal(doc.activeElement, $("newTitleInput"));
        assert.equal($("newTitleInput").getAttribute("aria-invalid"), "true");
        assert.deepEqual(storedBooks(storage), []);

        await addViaForm({ title: "T", author: "A", status: "read", rating: "4.5", lastRead: "" });
        assert.match(fieldError("rating"), /whole number/, "no half stars");
        await addViaForm({ title: "T", author: "A", status: "read", rating: "4", lastRead: "" });
        assert.equal(fieldError("rating"), "", "errors clear after a successful save");
        assert.equal(storedBooks(storage).length, 1);
    });

    test("a double submit adds the book once", async () => {
        const { storage, fill, $ } = await startOn();
        fill(DUNE);
        $("addBookButton").click();
        $("addBookButton").click();
        await settle();
        assert.equal(storedBooks(storage).length, 1);
    });

    test("a book created as Read earns one heart; an Unread one none", async () => {
        const { app, addViaForm } = await startOn();
        await addViaForm(DUNE);
        assert.equal(app.store.getState().heartCount, 0);
        await addViaForm(PIRANESI);
        assert.equal(app.store.getState().heartCount, 1);
    });
});

describe("editing books by stable ID", () => {
    async function twoTwins() {
        const ctx = await startOn();
        await ctx.addViaForm({ ...DUNE, title: "Twin", author: "First" });
        await ctx.addViaForm({ ...DUNE, title: "Twin", author: "Second" });
        return ctx;
    }

    test("Edit fills the form with that book; saving changes only that book (same ID, new updatedAt)", async () => {
        const { storage, cardIds, clickCard, formValues, fill, submit, $, announced } = await twoTwins();
        const [firstId, secondId] = cardIds();
        const before = storedBooks(storage);
        await clickCard(secondId, "edit");
        assert.equal(formValues().author, "Second");
        assert.equal($("addBookButton").textContent, "Save Changes");
        assert.equal($("formHeading").textContent, "Edit a Book");
        assert.equal($("cancelButton").hidden, false);
        fill({ status: "read", rating: "3", lastRead: "2026-12-01", series: "", genre: "Classic" });
        await submit();
        const after = storedBooks(storage);
        assert.deepEqual(after.map((b) => b.id), [firstId, secondId], "IDs and order unchanged");
        assert.deepEqual(after[0], before[0], "the other twin is untouched");
        assert.deepEqual([after[1].status, after[1].rating, after[1].lastRead, after[1].genre, after[1].series], ["read", 3, "2026-12-01", "Classic", ""]);
        assert.equal(after[1].createdAt, before[1].createdAt);
        assert.notEqual(after[1].updatedAt, before[1].updatedAt);
        assert.equal($("addBookButton").textContent, "Add Book", "back to add mode");
        assert.equal(announced(), "Saved changes to “Twin”.");
    });

    test("Cancel leaves the book unchanged and returns to add mode", async () => {
        const { storage, cardIds, clickCard, fill, $, formValues } = await twoTwins();
        const before = storedBooks(storage);
        await clickCard(cardIds()[0], "edit");
        fill({ title: "Changed" });
        $("cancelButton").click();
        await settle();
        assert.deepEqual(storedBooks(storage), before);
        assert.equal(formValues().title, "");
        assert.equal($("cancelButton").hidden, true);
    });

    test("while a search is applied, the list positions differ from the library, and the right book is still edited", async () => {
        const { storage, searchFor, cardIds, clickCard, fill, submit } = await twoTwins();
        const all = storedBooks(storage);
        await searchFor("second");
        const shown = cardIds();
        assert.deepEqual(shown, [all[1].id], "only the second twin is listed (position 0)");
        await clickCard(shown[0], "edit");
        fill({ title: "Renamed" });
        await submit();
        const after = storedBooks(storage);
        assert.equal(after.find((b) => b.id === all[1].id).title, "Renamed");
        assert.equal(after.find((b) => b.id === all[0].id).title, "Twin", "not the book at library position 0");
    });

    test("an old Read book without a rating can be favorited, but saving an edit asks for a rating", async () => {
        const raw = JSON.stringify([{ title: "Old", author: "A", read: "read", lastRead: "2026-01-01" }]);
        const storage = new MemoryStorage({ data: { books: raw } });
        const { cardIds, clickCard, submit, fieldError } = await startOn({ storage });
        const [id] = cardIds();
        await clickCard(id, "favorite");
        assert.equal(storedBooks(storage)[0].favorite, true);
        await clickCard(id, "edit");
        await submit();
        assert.match(fieldError("rating"), /Please choose a rating/);
        assertLegacyUntouched(storage, raw);
    });

    test("an unchanged edit saves nothing", async () => {
        const { storage, cardIds, clickCard, submit } = await twoTwins();
        const before = storage.getItem(KEYS.BOOKS);
        await clickCard(cardIds()[0], "edit");
        await submit();
        assert.equal(storage.getItem(KEYS.BOOKS), before);
    });
});

describe("deleting books by stable ID", () => {
    test("asks with the v1 wording; Cancel keeps it; OK deletes only that book", async () => {
        let answer = false;
        const ctx = await startOn({ confirm: () => answer });
        await ctx.addViaForm({ ...DUNE, title: "Same" });
        await ctx.addViaForm({ ...DUNE, title: "Same", author: "Other" });
        const [a, b] = ctx.cardIds();
        await ctx.clickCard(b, "delete");
        assert.deepEqual(ctx.win.confirms, ['Are you sure you want to delete "Same"?']);
        assert.equal(storedBooks(ctx.storage).length, 2, "declined: nothing deleted");
        answer = true;
        await ctx.clickCard(b, "delete");
        assert.deepEqual(storedBooks(ctx.storage).map((x) => x.id), [a]);
        assert.deepEqual(ctx.cardIds(), [a]);
        assert.equal(ctx.announced(), "Deleted “Same”.");
    });

    test("deleting the book being edited leaves edit mode", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(DUNE);
        const [id] = ctx.cardIds();
        await ctx.clickCard(id, "edit");
        await ctx.clickCard(id, "delete");
        assert.equal(ctx.$("addBookButton").textContent, "Add Book");
        assert.equal(ctx.formValues().title, "");
        assert.deepEqual(storedBooks(ctx.storage), []);
    });

    test("a deleted book's heart stays in the Heart Jar", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        await ctx.clickCard(ctx.cardIds()[0], "delete");
        assert.equal(ctx.app.store.getState().heartCount, 1);
    });

    test("deleting under a search deletes the listed book, not the one at that library position", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ ...DUNE, title: "Alpha" });
        await ctx.addViaForm({ ...DUNE, title: "Beta" });
        const [alpha, beta] = ctx.cardIds();
        await ctx.searchFor("beta");
        await ctx.clickCard(beta, "delete");
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.id), [alpha]);
        assert.deepEqual(ctx.cardIds(), [], "the search stays applied after a delete");
    });
});

describe("favorites", () => {
    test("toggles by ID, is saved, and is reflected in the button", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ ...DUNE, title: "One" });
        await ctx.addViaForm({ ...DUNE, title: "Two" });
        const [one, two] = ctx.cardIds();
        await ctx.clickCard(two, "favorite");
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.favorite), [false, true]);
        const button = ctx.card(two).query({ attr: ["data-action", "favorite"] })[0];
        assert.equal(button.textContent, "❤️");
        assert.equal(button.getAttribute("aria-pressed"), "true");
        assert.equal(button.getAttribute("aria-label"), "Remove Two from favorites");
        assert.equal(ctx.announced(), "Added “Two” to favorites.");
        await ctx.clickCard(two, "favorite");
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.favorite), [false, false]);
        assert.equal(ctx.card(one).query({ attr: ["data-action", "favorite"] })[0].textContent, "🤍");
    });
});

describe("search (v1 behavior, as extended in Phase 4)", () => {
    test("by title, author or series; Enter works; no match; empty shows all; nothing is saved", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        await ctx.addViaForm(DUNE);
        const before = ctx.storage.getItem(KEYS.BOOKS);
        await ctx.searchFor("CLARKE");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        await ctx.searchFor("chronicles");
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        ctx.$("authorInput").value = "dune";
        ctx.$("searchForm").submit(); // pressing Enter in the search box
        await settle();
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        await ctx.searchFor("zzz");
        assert.equal(ctx.$("results").query({ tag: "p" })[0].textContent, "No books match “zzz”."); // Phase 4 wording
        await ctx.searchFor("");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Dune"]);
        assert.equal(ctx.storage.getItem(KEYS.BOOKS), before);
    });

    test("adding a book keeps the search applied (Phase 4; v1 cleared it)", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        await ctx.searchFor("piranesi");
        await ctx.addViaForm(DUNE);
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        assert.equal(ctx.$("authorInput").value, "piranesi");
    });
});

describe("other tabs", () => {
    async function twoTabs() {
        const { storage } = await readyStorage();
        const locks = new FakeLockManager();
        const ctx = await startOn({ storage, locks });
        await ctx.addViaForm(DUNE);
        const other = makeStore(storage, { tabId: "tab-b", locks });
        await other.load();
        return { ...ctx, other, id: ctx.cardIds()[0] };
    }

    test("a change in another tab appears when the storage event arrives", async () => {
        const ctx = await twoTabs();
        const book = (await ctx.other.load()).library.books[0];
        await ctx.other.commit(editBook(ctx.id, { title: "Dune Messiah" }, book.updatedAt));
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.deepEqual(ctx.cardTitles(), ["Dune Messiah"]);
    });

    test("editing a book that changed in another tab: refused, typing kept, 'Show the latest version' loads it", async () => {
        const ctx = await twoTabs();
        await ctx.clickCard(ctx.id, "edit");
        const book = (await ctx.other.load()).library.books[0];
        await ctx.other.commit(editBook(ctx.id, { genre: "Classic" }, book.updatedAt));
        ctx.fill({ title: "My typing" });
        await ctx.submit();
        assert.equal(storedBooks(ctx.storage)[0].title, "Dune", "not overwritten");
        assert.equal(storedBooks(ctx.storage)[0].genre, "Classic");
        assert.match(ctx.messageTexts().join(" "), /changed in another tab.*Your typing is still in the form/);
        assert.equal(ctx.formValues().title, "My typing");
        const showLatest = ctx.$("messages").query({ tag: "button" }).find((b) => b.textContent === "Show the latest version");
        showLatest.click();
        await settle();
        assert.equal(ctx.formValues().genre, "Classic");
        assert.equal(ctx.formValues().title, "Dune");
        ctx.fill({ title: "Now saved" });
        await ctx.submit();
        assert.deepEqual([storedBooks(ctx.storage)[0].title, storedBooks(ctx.storage)[0].genre], ["Now saved", "Classic"]);
    });

    test("editing a book deleted in another tab: refused; the form keeps the typing as a new book", async () => {
        const ctx = await twoTabs();
        await ctx.clickCard(ctx.id, "edit");
        const { deleteBook } = await import("../js/library.js");
        await ctx.other.commit(deleteBook(ctx.id));
        ctx.fill({ title: "Keep me" });
        await ctx.submit();
        assert.match(ctx.messageTexts().join(" "), /deleted in another tab/);
        assert.equal(ctx.$("addBookButton").textContent, "Add Book");
        assert.equal(ctx.formValues().title, "Keep me");
        await ctx.submit();
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.title), ["Keep me"]);
        assert.notEqual(storedBooks(ctx.storage)[0].id, ctx.id, "re-added under a new ID");
    });

    test("favoriting a book deleted in another tab removes it from the list", async () => {
        const ctx = await twoTabs();
        const { deleteBook } = await import("../js/library.js");
        await ctx.other.commit(deleteBook(ctx.id));
        await ctx.clickCard(ctx.id, "favorite");
        assert.deepEqual(ctx.cardIds(), []);
        assert.deepEqual(storedBooks(ctx.storage), []);
    });

    test("stop() removes the storage listener", async () => {
        const ctx = await startOn();
        assert.equal(ctx.win.listenerCount("storage"), 1);
        ctx.app.stop();
        assert.equal(ctx.win.listenerCount("storage"), 0);
    });
});
