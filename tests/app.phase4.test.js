// Phase 4 on the real page (app.js -> controller -> store -> render): live
// search across every field, the status filter, both together, clearing, the
// result count, empty results, and the search and filter surviving add, edit,
// delete and favorite. Every store snapshot is deep-frozen; searching and
// filtering never write to storage.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS } from "../js/storageKeys.js";
import { assertNoLegacyViolations } from "./support/memoryStorage.js";
import { startOn, storedBooks, settle } from "./support/appHelpers.js";

after(() => assertNoLegacyViolations());

const BOOKS = [
    { title: "Piranesi", author: "Susanna Clarke", series: "", genre: "Fantasy", status: "read", rating: "5", lastRead: "2026-05-09" },
    { title: "Dune", author: "Frank Herbert", series: "Dune Chronicles", genre: "Science Fiction", status: "unread", rating: "", lastRead: "" },
    { title: "Le Petit Prince", author: "Antoine de Saint-Exupéry", series: "", genre: "Fable", status: "read", rating: "4", lastRead: "" },
    { title: "The Hobbit", author: "J.R.R. Tolkien", series: "Middle-earth", genre: "Fantasy", status: "unread", rating: "", lastRead: "" }
];

async function library() {
    const ctx = await startOn();
    for (const book of BOOKS) await ctx.addViaForm(book);
    const ids = Object.fromEntries(storedBooks(ctx.storage).map((b) => [b.title, b.id]));
    return { ...ctx, ids };
}

describe("live search", () => {
    test("the list follows the search box as Lily types, across every field", async () => {
        const ctx = await library();
        const before = ctx.storage.getItem(KEYS.BOOKS);
        await ctx.typeSearch("f");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Dune", "Le Petit Prince", "The Hobbit"], "f: Fantasy, Frank, Fable, Fiction");
        await ctx.typeSearch("fa");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince", "The Hobbit"]);
        await ctx.typeSearch("fan");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "The Hobbit"], "genre");
        await ctx.typeSearch("herbert");
        assert.deepEqual(ctx.cardTitles(), ["Dune"], "author");
        await ctx.typeSearch("middle-earth");
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"], "series");
        await ctx.typeSearch("PIRANESI");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"], "title, any case");
        assert.equal(ctx.storage.getItem(KEYS.BOOKS), before, "searching never saves");
    });

    test("accents and several words", async () => {
        const ctx = await library();
        await ctx.typeSearch("exupery");
        assert.deepEqual(ctx.cardTitles(), ["Le Petit Prince"]);
        await ctx.typeSearch("fantasy tolkien");
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
        await ctx.typeSearch("tolkien   fantasy ");
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
    });

    test("typing and the Search button give the same result", async () => {
        const ctx = await library();
        await ctx.typeSearch("chronicles");
        const typed = ctx.cardIds();
        await ctx.searchFor("chronicles");
        assert.deepEqual(ctx.cardIds(), typed);
    });

    test("book details in the search reach the page as text", async () => {
        const ctx = await library();
        const hostile = `<img src=x onerror="alert(1)">`;
        await ctx.typeSearch(hostile);
        assert.equal(ctx.emptyText(), `No books match “${hostile}”.`);
        assert.deepEqual(ctx.doc.body.query({ tag: "img" }).map((n) => n.getAttribute("src")), ["images/IMG_7542.jpeg"], "only the approved homepage photo");
    });
});

describe("status filter", () => {
    test("All / Read / Unread, shown as pressed buttons", async () => {
        const ctx = await library();
        assert.deepEqual(ctx.pressedFilters(), ["all"]);
        await ctx.clickFilter("read");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"]);
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        await ctx.clickFilter("unread");
        assert.deepEqual(ctx.cardTitles(), ["Dune", "The Hobbit"]);
        assert.deepEqual(ctx.pressedFilters(), ["unread"]);
        await ctx.clickFilter("all");
        assert.equal(ctx.cardTitles().length, 4);
    });

    test("search and filter work together; changing one keeps the other", async () => {
        const ctx = await library();
        await ctx.typeSearch("fantasy");
        await ctx.clickFilter("unread");
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
        assert.equal(ctx.$("authorInput").value, "fantasy", "the filter did not clear the search");
        await ctx.typeSearch("piranesi");
        assert.deepEqual(ctx.pressedFilters(), ["unread"], "typing did not reset the filter");
        assert.equal(ctx.emptyText(), "No unread books match “piranesi”.");
        await ctx.clickFilter("read");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
    });

    test("filtering never saves", async () => {
        const ctx = await library();
        const before = ctx.storage.getItem(KEYS.BOOKS);
        await ctx.clickFilter("read");
        await ctx.clickFilter("unread");
        assert.equal(ctx.storage.getItem(KEYS.BOOKS), before);
    });
});

describe("clearing the search", () => {
    test("the Clear button shows only when something is typed, empties the box, keeps the filter, and focuses the box", async () => {
        const ctx = await library();
        assert.equal(ctx.$("clearSearchButton").hidden, true);
        await ctx.clickFilter("read");
        await ctx.typeSearch("zzz");
        assert.equal(ctx.$("clearSearchButton").hidden, false);
        ctx.$("clearSearchButton").click();
        await settle();
        assert.equal(ctx.$("authorInput").value, "");
        assert.equal(ctx.doc.activeElement, ctx.$("authorInput"), "focus is not lost when the button hides");
        assert.equal(ctx.$("clearSearchButton").hidden, true);
        assert.deepEqual(ctx.pressedFilters(), ["read"], "the filter stays");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"]);
    });

    test("Escape in the search box clears it and keeps the filter", async () => {
        const ctx = await library();
        await ctx.clickFilter("unread");
        await ctx.typeSearch("dune");
        assert.equal(await ctx.pressKeyInSearch("Escape"), false);
        assert.equal(ctx.$("authorInput").value, "");
        assert.deepEqual(ctx.cardTitles(), ["Dune", "The Hobbit"]);
        assert.deepEqual(ctx.pressedFilters(), ["unread"]);
    });

    test("an emptied box (backspacing) shows every book again", async () => {
        const ctx = await library();
        await ctx.typeSearch("dune");
        await ctx.typeSearch("");
        assert.equal(ctx.cardTitles().length, 4);
        assert.equal(ctx.$("clearSearchButton").hidden, true);
    });
});

describe("result count and empty results", () => {
    test("the count follows the search and filter", async () => {
        const ctx = await library();
        assert.equal(ctx.countText(), "4 books");
        await ctx.clickFilter("read");
        assert.equal(ctx.countText(), "Showing 2 of 4 books");
        await ctx.typeSearch("prince");
        assert.equal(ctx.countText(), "Showing 1 of 4 books");
        await ctx.typeSearch("zzz");
        assert.equal(ctx.countText(), "Showing 0 of 4 books");
        assert.equal(ctx.$("resultCount").getAttribute("role"), "status", "announced politely to screen readers");
    });

    test("no count for an empty library", async () => {
        const ctx = await startOn();
        assert.equal(ctx.countText(), "");
        assert.equal(ctx.emptyText(), "Your library is empty.");
        await ctx.clickFilter("read");
        assert.equal(ctx.emptyText(), "Your library is empty.");
    });

    test("empty results explain why and offer to undo it", async () => {
        const ctx = await library();
        await ctx.clickFilter("read");
        await ctx.typeSearch("dune");
        assert.equal(ctx.emptyText(), "No read books match “dune”.");
        assert.deepEqual(ctx.regionButtons("results"), ["Clear search", "Show all books"]);
        await ctx.clickRegionButton("results", "Show all books");
        assert.deepEqual(ctx.pressedFilters(), ["all"]);
        assert.equal(ctx.$("authorInput").value, "dune", "only the filter was undone");
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        await ctx.typeSearch("zzz");
        await ctx.clickRegionButton("results", "Clear search");
        assert.equal(ctx.$("authorInput").value, "");
        assert.equal(ctx.cardTitles().length, 4);
    });

    test("a filter with no books says so plainly", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(BOOKS[1]);
        await ctx.clickFilter("read");
        assert.equal(ctx.emptyText(), "You haven't marked any books as Read yet.");
        assert.deepEqual(ctx.regionButtons("results"), ["Show all books"]);
    });
});

describe("the search and filter survive book actions", () => {
    test("adding a book keeps both; a hidden new book is pointed out", async () => {
        const ctx = await library();
        await ctx.typeSearch("fantasy");
        await ctx.clickFilter("read");
        await ctx.addViaForm({ title: "Jonathan Strange", author: "Susanna Clarke", genre: "Fantasy", status: "read", rating: "5" });
        assert.equal(ctx.$("authorInput").value, "fantasy");
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Jonathan Strange"], "the new book matches, so it is listed");
        assert.equal(ctx.noteText(), "");
        assert.equal(ctx.announced(), "Added “Jonathan Strange”.");

        await ctx.addViaForm({ title: "Emma", author: "Jane Austen", status: "unread" });
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Jonathan Strange"]);
        assert.equal(ctx.noteText(), "“Emma” is saved, but the current search or filter hides it.");
        assert.deepEqual(ctx.regionButtons("searchNote"), ["Clear search", "Show all books"]);
        assert.equal(ctx.announced(), "Added “Emma”. The current search or filter hides it.");
        assert.equal(storedBooks(ctx.storage).at(-1).title, "Emma", "it was saved");
    });

    test("the note's buttons reveal the book; changing the search dismisses the note", async () => {
        const ctx = await library();
        await ctx.clickFilter("unread");
        await ctx.addViaForm({ title: "Emma", author: "Jane Austen", status: "read", rating: "3" });
        assert.notEqual(ctx.noteText(), "");
        await ctx.clickRegionButton("searchNote", "Show all books");
        assert.ok(ctx.cardTitles().includes("Emma"));
        assert.equal(ctx.noteText(), "");
        assert.equal(ctx.doc.activeElement.getAttribute("data-filter"), "all", "focus moves to the All books filter");

        await ctx.clickFilter("unread");
        await ctx.addViaForm({ title: "Persuasion", author: "Jane Austen", status: "read", rating: "4" });
        assert.notEqual(ctx.noteText(), "");
        await ctx.typeSearch("d");
        assert.equal(ctx.noteText(), "");
    });

    test("editing keeps both, edits by stable ID, and a book edited out of the filter is pointed out", async () => {
        const ctx = await library();
        await ctx.clickFilter("unread");
        await ctx.typeSearch("e");
        assert.deepEqual(ctx.cardTitles(), ["Dune", "The Hobbit"]);
        const hobbit = ctx.ids["The Hobbit"];
        await ctx.clickCard(hobbit, "edit");
        ctx.fill({ status: "read", rating: "5" });
        await ctx.submit();
        assert.equal(storedBooks(ctx.storage).find((b) => b.id === hobbit).status, "read", "the listed book was edited");
        assert.equal(storedBooks(ctx.storage).find((b) => b.id === ctx.ids.Dune).status, "unread", "not the book at its list position");
        assert.equal(ctx.$("authorInput").value, "e");
        assert.deepEqual(ctx.pressedFilters(), ["unread"]);
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        assert.equal(ctx.noteText(), "“The Hobbit” is saved, but the current search or filter hides it.");
        assert.equal(ctx.announced(), "Saved changes to “The Hobbit”. The current search or filter hides it.");
    });

    test("deleting keeps both and deletes the listed book by ID", async () => {
        const ctx = await library();
        await ctx.clickFilter("read");
        await ctx.typeSearch("p");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"]);
        await ctx.clickCard(ctx.ids["Le Petit Prince"], "delete");
        assert.deepEqual(storedBooks(ctx.storage).map((b) => b.title), ["Piranesi", "Dune", "The Hobbit"]);
        assert.equal(ctx.$("authorInput").value, "p");
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        assert.equal(ctx.countText(), "Showing 1 of 3 books");
    });

    test("favoriting keeps both and favorites the listed book by ID", async () => {
        const ctx = await library();
        await ctx.clickFilter("unread");
        await ctx.typeSearch("hobbit");
        await ctx.clickCard(ctx.ids["The Hobbit"], "favorite");
        const stored = storedBooks(ctx.storage);
        assert.deepEqual(stored.filter((b) => b.favorite).map((b) => b.title), ["The Hobbit"]);
        assert.equal(ctx.$("authorInput").value, "hobbit");
        assert.deepEqual(ctx.pressedFilters(), ["unread"]);
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
    });

    test("a change from another tab keeps both", async () => {
        const ctx = await library();
        await ctx.clickFilter("read");
        await ctx.typeSearch("p");
        ctx.win.fireStorage(KEYS.BOOKS);
        await settle();
        assert.equal(ctx.$("authorInput").value, "p");
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"]);
    });

    test("the controller takes filters directly and falls back to All for an unknown one", async () => {
        const ctx = await library();
        await ctx.typeSearch("dune");
        const { controller } = ctx.app;
        controller.setFilter("unread");
        await settle();
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        assert.equal(controller.getState().filter, "unread");
        controller.setFilter("nonsense");
        assert.equal(controller.getState().filter, "all", "an unknown filter falls back to All");
    });
});

describe("keyboard access", () => {
    test("every search control is a real button or input, in reading order, with labels", async () => {
        const ctx = await library();
        const form = ctx.$("searchForm");
        const controls = form.query({ tag: "button" }).map((b) => b.getAttribute("id") ?? b.getAttribute("data-filter"));
        assert.deepEqual(controls, ["searchButton", "clearSearchButton", "resetSearchButton", "all", "read", "unread"]);
        for (const button of form.query({ tag: "button" })) assert.equal(button.getAttribute("tabindex"), null, "no tabindex tricks");
        assert.equal(ctx.$("statusFilter").getAttribute("role"), "group");
        assert.ok(ctx.$("statusFilter").getAttribute("aria-label"));
        assert.equal(ctx.$("authorInput").getAttribute("aria-describedby"), "searchHelp");
        assert.match(ctx.$("searchHelp").textContent, /Escape/);
    });
});

// Regressions from the Phase 4 browser test. The cause was a stale browser
// cache (the Phase 4 page ran with Phase 3 scripts), fixed by versioned file
// URLs (see static.test.js); these pin the behavior that was reported.
describe("browser-test regressions", () => {
    /** Types like a keyboard: one input event per character, on top of what is there. */
    async function typeKeys(ctx, text) {
        for (const char of text) await ctx.typeSearch(ctx.$("authorInput").value + char);
    }
    async function replaceTyping(ctx, text) {
        await ctx.typeSearch("");
        await typeKeys(ctx, text);
    }

    test("Dune, dune, DUNE and dUnE give identical results, typed one after another without Search or clearing", async () => {
        const ctx = await library();
        await ctx.addViaForm({ title: "Dune Messiah", author: "Frank Herbert", status: "read", rating: "4" });
        const results = [];
        for (const word of ["Dune", "dune", "DUNE", "dUnE"]) {
            await replaceTyping(ctx, word);
            results.push({ titles: ctx.cardTitles(), count: ctx.countText() });
        }
        assert.deepEqual(results[0], { titles: ["Dune", "Dune Messiah"], count: "Showing 2 of 5 books" });
        for (const result of results) assert.deepEqual(result, results[0]);
    });

    test("every keystroke updates the list; consecutive searches need no Search click", async () => {
        const ctx = await library();
        await typeKeys(ctx, "p");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"], "after p");
        await typeKeys(ctx, "i");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"], "after i");
        await typeKeys(ctx, "r");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"], "after r");
        await replaceTyping(ctx, "herbert");
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        await replaceTyping(ctx, "TOLKIEN");
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
        await ctx.typeSearch("TOLKIE"); // backspace
        assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
        await ctx.typeSearch("");
        assert.equal(ctx.cardTitles().length, 4);
        assert.equal(ctx.$("searchButton").focusCount, 0, "the Search button was never needed");
    });

    describe("Reset search & filters", () => {
        test("is always visible and enabled, even with nothing to reset", async () => {
            const ctx = await library();
            const reset = ctx.$("resetSearchButton");
            assert.equal(reset.textContent.trim(), "Reset search & filters");
            assert.equal(reset.hidden, false);
            assert.equal(reset.disabled, false);
            assert.equal(reset.getAttribute("type"), "button");
            await ctx.typeSearch("dune");
            await ctx.clickFilter("read");
            assert.equal(reset.hidden, false);
        });

        test("clears the search and the filter, restores the library and count, clears the note, focuses the search box", async () => {
            const ctx = await library();
            await ctx.clickFilter("unread");
            await ctx.addViaForm({ title: "Emma", author: "Jane Austen", status: "read", rating: "3" });
            await ctx.typeSearch("e");
            await ctx.clickFilter("unread");
            await ctx.addViaForm({ title: "Persuasion", author: "Jane Austen", status: "read", rating: "4" });
            assert.notEqual(ctx.noteText(), "", "a hidden-book note is showing");
            ctx.$("resetSearchButton").click();
            await settle();
            assert.equal(ctx.$("authorInput").value, "");
            assert.deepEqual(ctx.pressedFilters(), ["all"]);
            assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Dune", "Le Petit Prince", "The Hobbit", "Emma", "Persuasion"]);
            assert.equal(ctx.countText(), "6 books");
            assert.equal(ctx.noteText(), "");
            assert.equal(ctx.$("clearSearchButton").hidden, true);
            assert.equal(ctx.doc.activeElement, ctx.$("authorInput"));
            const state = ctx.app.controller.getState();
            assert.deepEqual([state.query, state.filter, state.lastSaved], ["", "all", null]);
        });

        test("works without entering the search box first (focus elsewhere)", async () => {
            const ctx = await library();
            await ctx.typeSearch("dune");
            await ctx.clickFilter("unread");
            const favorite = ctx.card(ctx.ids.Dune).query({ attr: ["data-action", "favorite"] })[0];
            favorite.focus();
            assert.equal(ctx.doc.activeElement, favorite);
            ctx.$("resetSearchButton").click();
            await settle();
            assert.equal(ctx.cardTitles().length, 4);
            assert.deepEqual(ctx.pressedFilters(), ["all"]);
            assert.equal(ctx.$("authorInput").value, "");
        });

        test("empty results become the whole library", async () => {
            const ctx = await library();
            await ctx.clickFilter("read");
            await ctx.typeSearch("zzz");
            assert.equal(ctx.emptyText(), "No read books match “zzz”.");
            ctx.$("resetSearchButton").click();
            await settle();
            assert.equal(ctx.emptyText(), "");
            assert.equal(ctx.cardTitles().length, 4);
        });

        test("search and filters keep working together after a reset", async () => {
            const ctx = await library();
            await ctx.typeSearch("fantasy");
            await ctx.clickFilter("read");
            ctx.$("resetSearchButton").click();
            await settle();
            await typeKeys(ctx, "Fantasy");
            assert.deepEqual(ctx.cardTitles(), ["Piranesi", "The Hobbit"]);
            await ctx.clickFilter("unread");
            assert.deepEqual(ctx.cardTitles(), ["The Hobbit"]);
            assert.equal(ctx.$("authorInput").value, "Fantasy");
            assert.equal(ctx.countText(), "Showing 1 of 4 books");
        });

        test("never saves", async () => {
            const ctx = await library();
            const before = ctx.storage.getItem(KEYS.BOOKS);
            await ctx.typeSearch("dune");
            ctx.$("resetSearchButton").click();
            await settle();
            assert.equal(ctx.storage.getItem(KEYS.BOOKS), before);
        });
    });

    test("Escape clears only the search, immediately, and keeps the filter", async () => {
        const ctx = await library();
        await ctx.clickFilter("read");
        await typeKeys(ctx, "PRINCE");
        assert.deepEqual(ctx.cardTitles(), ["Le Petit Prince"]);
        assert.equal(await ctx.pressKeyInSearch("Escape"), false);
        assert.equal(ctx.$("authorInput").value, "");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Le Petit Prince"], "updated at once, filter kept");
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        assert.equal(ctx.countText(), "Showing 2 of 4 books");
        await typeKeys(ctx, "pir");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"], "typing works again right after Escape");
    });

    test("the search box asks phones not to capitalize or autocorrect", async () => {
        const ctx = await startOn();
        const input = ctx.$("authorInput");
        assert.deepEqual(
            ["autocapitalize", "autocorrect", "spellcheck", "autocomplete"].map((a) => input.getAttribute(a)),
            ["off", "off", "false", "off"]
        );
    });
});
