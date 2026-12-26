// Phase 8 on the real page: the homepage photo stays exactly as referenced
// through every render, and the regrouped Add a Book form keeps its data and
// validation behavior for Read and Unread books (Last Read is only hidden by
// CSS while Unread is chosen: its value is still read and saved). Every store
// snapshot is deep-frozen. The photo file itself is never opened.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { assertNoLegacyViolations } from "./support/memoryStorage.js";
import { startOn, readyStorage, storedBooks, settle } from "./support/appHelpers.js";
import { KEYS } from "../js/storageKeys.js";
import { fireEvent } from "./support/fakeDom.js";
import { exportedBackup } from "./support/backupHelpers.js";

after(() => assertNoLegacyViolations());

const PHOTO = "images/IMG_7542.jpeg";
const photos = (ctx) => ctx.doc.body.query({ tag: "img" });

function assertPhoto(ctx, when) {
    const images = photos(ctx);
    assert.equal(images.length, 1, `${when}: one image`);
    assert.equal(images[0].getAttribute("src"), PHOTO, when);
    assert.equal(images[0].getAttribute("alt"), "Lily and Troy", when);
    assert.equal(images[0].parentNode.tagName, "HEADER", when);
}

describe("the homepage photo", () => {
    test("present from the start and unchanged through adding, searching, editing, deleting and importing", async () => {
        const ctx = await startOn();
        assertPhoto(ctx, "first render");
        const original = photos(ctx)[0];
        await ctx.addViaForm({ title: "Piranesi", author: "Susanna Clarke", status: "read", rating: "5" });
        await ctx.typeSearch("pira");
        await ctx.clickFilter("read");
        await ctx.clickCard(ctx.cardIds()[0], "edit");
        ctx.fill({ title: "Piranesi (2)" });
        await ctx.submit();
        await ctx.clickCard(ctx.cardIds()[0], "delete");
        const backup = await exportedBackup();
        ctx.$("importFileInput").files = [{ name: "b.json", size: backup.text.length, text: async () => backup.text }];
        fireEvent(ctx.$("importFileInput"), "change");
        await settle();
        await ctx.clickRegionButton("importPanel", "Replace my library");
        assertPhoto(ctx, "after every action");
        assert.equal(photos(ctx)[0], original, "the same element: never re-rendered");
    });

    test("not a tab stop, and no part of any rendered region", async () => {
        const ctx = await startOn();
        const img = photos(ctx)[0];
        assert.equal(img.getAttribute("tabindex"), null);
        for (const id of ["statusBanner", "messages", "heartJar", "results", "importPanel", "searchNote"]) {
            for (let n = img; n; n = n.parentNode) assert.notEqual(n, ctx.$(id), id);
        }
    });

    test("the homepage message is unchanged on the running page", async () => {
        const ctx = await startOn();
        const texts = ctx.doc.body.query({ attr: ["class", "subtitle"] }).map((p) => p.textContent.trim());
        assert.deepEqual(texts, ["A cozy place to keep track of every adventure you've read.", "Made with love by your man❤️🩵"]);
    });
});

describe("the Add a Book form, Read and Unread", () => {
    test("a Read book is saved with its rating and Last Read date", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ title: "Dune", author: "Frank Herbert", status: "read", rating: "5", lastRead: "2026-05-09" });
        const [book] = storedBooks(ctx.storage);
        assert.deepEqual([book.status, book.rating, book.lastRead], ["read", 5, "2026-05-09"]);
        assert.equal(ctx.formValues().status, "unread", "the form resets to Unread, as before");
        assert.equal(ctx.formValues().lastRead, "");
    });

    test("an Unread book is saved without a date; a rating stays optional", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ title: "Emma", author: "Jane Austen", status: "unread" });
        await ctx.addViaForm({ title: "Persuasion", author: "Jane Austen", status: "unread", rating: "3" });
        const books = storedBooks(ctx.storage);
        assert.deepEqual(books.map((b) => [b.status, b.rating, b.lastRead]), [["unread", null, ""], ["unread", 3, ""]]);
    });

    test("saving a Read book as Unread keeps its stored Last Read date (data behavior unchanged)", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ title: "Dune", author: "Frank Herbert", status: "read", rating: "5", lastRead: "2026-05-09" });
        const id = ctx.cardIds()[0];
        await ctx.clickCard(id, "edit");
        assert.equal(ctx.formValues().lastRead, "2026-05-09", "the date is in the (hidden while Unread) field");
        ctx.fill({ status: "unread" });
        await ctx.submit();
        const [book] = storedBooks(ctx.storage);
        assert.deepEqual([book.status, book.rating, book.lastRead], ["unread", 5, "2026-05-09"]);
    });

    test("validation is unchanged: Read needs a rating; a future Last Read is refused even while Unread", async () => {
        const ctx = await startOn();
        await ctx.addViaForm({ title: "Dune", author: "Frank Herbert", status: "read" });
        assert.equal(ctx.fieldError("rating"), "Please choose a rating from 1 to 5 stars for books you've read.");
        assert.equal(storedBooks(ctx.storage).length, 0);
        ctx.fill({ status: "unread", rating: "", lastRead: "2099-01-01" });
        await ctx.submit();
        assert.equal(ctx.fieldError("lastRead"), "Last Read can't be in the future.");
        assert.equal(ctx.$("newLastReadInput").getAttribute("aria-invalid"), "true", "so the field stays visible (style.css)");
        assert.equal(storedBooks(ctx.storage).length, 0);
    });

    test("the fields keep their order, labels and hint", async () => {
        const ctx = await startOn();
        const ids = ctx.$("bookForm").findAll((n) => ["INPUT", "SELECT"].includes(n.tagName)).map((n) => n.getAttribute("id"));
        assert.deepEqual(ids, ["newTitleInput", "newAuthorInput", "newSeriesInput", "newGenreInput", "newReadInput", "newRatingInput", "newLastReadInput"]);
        assert.equal(ctx.$("newRatingHint").textContent, "Required for books you've read.");
        assert.equal(ctx.$("newLastReadInput").parentNode.getAttribute("class"), "field field-last-read");
    });

    test("read-only states still disable every field (nested groups included)", async () => {
        // Read-only: another tab holds the library's lease (as in app.states.test.js).
        const { storage } = await readyStorage({ books: [{ title: "Emma", author: "Jane Austen", status: "unread" }] });
        storage.map.set(KEYS.LEASE, JSON.stringify({ owner: "other-tab", token: "t", expires: Date.parse("2030-01-01") }));
        const ctx = await startOn({ storage, locks: null });
        assert.equal(ctx.app.store.getState().status, "read-only", "precondition: read-only");
        const fieldIds = ["newTitleInput", "newAuthorInput", "newSeriesInput", "newGenreInput", "newReadInput", "newRatingInput", "newLastReadInput"];
        const groups = ctx.$("bookFieldset").query({ tag: "fieldset" });
        assert.equal(groups.length, 2, "both groups sit inside the fieldset the app disables");
        assert.equal(ctx.$("bookFieldset").disabled, true);
        for (const id of fieldIds) assert.equal(ctx.$(id).disabled, true, `${id} is disabled`);
        for (const group of groups) {
            for (const control of group.findAll((n) => ["INPUT", "SELECT"].includes(n.tagName))) {
                assert.equal(control.disabled, true, `${control.getAttribute("id")} (in a nested group) is disabled`);
            }
        }
        assert.equal(ctx.$("addBookButton").disabled, true);
        // Once the other tab is done, every field works again.
        storage.map.delete(KEYS.LEASE);
        await ctx.clickBanner("Try again");
        assert.equal(ctx.app.store.getState().status, "ready");
        for (const id of fieldIds) assert.equal(ctx.$(id).disabled, false, `${id} is enabled again`);
        assert.equal(ctx.$("addBookButton").disabled, false);
    });
});
