// Phase 5 on the real page: Export Library and Import Library (a full
// restore with a preview and two confirmations), their messages, and the
// search and filter afterwards. Every store snapshot is deep-frozen.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { KEYS, KEY_PREFIXES } from "../js/storageKeys.js";
import { replaceConfirmText } from "../js/controller.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError, securityError } from "./support/memoryStorage.js";
import { startOn, storedBooks, settle } from "./support/appHelpers.js";
import { fireEvent } from "./support/fakeDom.js";
import { exportedBackup, edited } from "./support/backupHelpers.js";

after(() => assertNoLegacyViolations());

const PERSUASION = { title: "Persuasion", author: "Jane Austen", status: "read", rating: "4" };
const EMMA = { title: "Emma", author: "Jane Austen", status: "unread" };

const fakeFile = (text, name = "lilys-library-backup-2026-12-24.json", extra = {}) => ({ name, size: text.length, text: async () => text, ...extra });

async function page(options = {}) {
    const ctx = await startOn(options);
    await ctx.addViaForm(PERSUASION);
    await ctx.addViaForm(EMMA);
    const panelText = () => ctx.$("importPanel").textContent.replace(/\s+/g, " ").trim();
    const panelButtons = () => ctx.regionButtons("importPanel");
    async function choose(file) {
        ctx.$("importFileInput").files = [file];
        fireEvent(ctx.$("importFileInput"), "change");
        await settle();
    }
    async function clickPanel(label) {
        await ctx.clickRegionButton("importPanel", label);
    }
    return { ...ctx, panelText, panelButtons, choose, clickPanel };
}

describe("Export Library", () => {
    test("downloads a complete backup without changing anything", async () => {
        const ctx = await page();
        const before = ctx.storage.snapshot();
        assert.equal(ctx.$("exportButton").disabled, false);
        ctx.$("exportButton").click();
        await settle();
        assert.equal(ctx.win.downloads.length, 1);
        const data = JSON.parse(ctx.win.downloads[0].text);
        assert.equal(data.app, "lilys-library");
        assert.deepEqual(data.library.books, storedBooks(ctx.storage));
        assert.equal(ctx.win.downloads[0].type, "application/json;charset=utf-8");
        assert.match(ctx.$("backupNote").textContent, /^Your backup file is ready \(lilys-library-backup-\d{4}-\d{2}-\d{2}\.json\)\. Check your downloads and keep it somewhere safe\.$/);
        assert.match(ctx.announced(), /^Your backup file lilys-library-backup-\d{4}-\d{2}-\d{2}\.json is ready\. Check your downloads\.$/);
        assert.doesNotMatch(ctx.$("backupNote").textContent + ctx.announced(), /Downloaded/, "never claims the download finished");
        assert.equal(ctx.$("backupNote").hidden, false);
        assert.deepEqual(ctx.storage.snapshot(), before);
    });

    test("a download failure is explained; nothing changes", async () => {
        const ctx = await page();
        ctx.win.URL.createObjectURL = () => { throw new Error("blocked"); };
        const before = ctx.storage.snapshot();
        ctx.$("exportButton").click();
        await settle();
        assert.match(ctx.$("backupNote").textContent, /couldn't be downloaded\. Nothing was changed/);
        assert.match(ctx.$("backupNote").getAttribute("class"), /tone-error/);
        assert.deepEqual(ctx.storage.snapshot(), before);
    });

    test("available in a memory-only session; Import is not", async () => {
        const ctx = await startOn({ storage: new MemoryStorage({ onSet: () => securityError() }) });
        await ctx.clickBanner("Continue without saving");
        await ctx.addViaForm(EMMA);
        assert.equal(ctx.$("exportButton").disabled, false);
        assert.equal(ctx.$("importButton").disabled, true);
        assert.match(ctx.$("importHint").textContent, /memory only/);
        ctx.$("exportButton").click();
        await settle();
        assert.equal(JSON.parse(ctx.win.downloads.at(-1).text).library.books[0].title, "Emma");
    });
});

describe("Import Library", () => {
    test("the button opens the file chooser", async () => {
        const ctx = await page();
        let opened = 0;
        ctx.$("importFileInput").addEventListener("click", () => { opened += 1; });
        ctx.$("importButton").click();
        await settle();
        assert.equal(opened, 1);
    });

    test("a valid backup shows a preview; nothing changes until Lily confirms twice", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        const before = ctx.storage.snapshot();
        await ctx.choose(fakeFile(backup.text));
        assert.equal(ctx.$("importPanel").hidden, false);
        const text = ctx.panelText();
        assert.match(text, /Replace your library with this backup\?/);
        assert.match(text, /File: lilys-library-backup-2026-12-24\.json/);
        assert.match(text, /3 books: 2 read, 1 unread/);
        assert.match(text, /1 favorite/);
        assert.match(text, /1 heart in its Heart Jar/);
        assert.match(text, /replaces your whole current library \(2 books\) with the 3 books in this file\. They are not combined\./);
        assert.match(text, /safety copy/);
        assert.match(text, /Extra details this version doesn't use are kept/);
        assert.deepEqual(ctx.panelButtons(), ["Replace my library", "Download my current library first", "Cancel"]);
        assert.equal(ctx.doc.activeElement, ctx.$("importPanel"), "focus moves to the preview");
        assert.deepEqual(ctx.storage.snapshot(), before, "choosing a file changes nothing");
    });

    test("replacing: second confirmation, then the library is the backup's, with a success message", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Replace my library");
        assert.deepEqual(ctx.win.confirms.at(-1), replaceConfirmText(2, 3, "lilys-library-backup-2026-12-24.json"));
        assert.deepEqual(storedBooks(ctx.storage), backup.data.library.books);
        assert.deepEqual(ctx.cardIds(), backup.data.library.books.map((b) => b.id));
        assert.equal(ctx.$("importPanel").hidden, true);
        assert.ok(ctx.messageTexts().includes("Your library was restored from “lilys-library-backup-2026-12-24.json”: 3 books. A safety copy of your previous library was saved in this browser."));
        assert.equal(Object.keys(ctx.storage.snapshot()).filter((k) => k.startsWith(KEY_PREFIXES.PRE_RESTORE)).length, 1);
        assert.equal(ctx.countText(), "3 books");
    });

    test("declining the second confirmation changes nothing and keeps the preview", async () => {
        let answer = true;
        const backup = await exportedBackup();
        const ctx = await page({ confirm: () => answer });
        const before = ctx.storage.snapshot();
        await ctx.choose(fakeFile(backup.text));
        answer = false;
        await ctx.clickPanel("Replace my library");
        assert.deepEqual(ctx.storage.snapshot(), before);
        assert.equal(ctx.$("importPanel").hidden, false);
    });

    test("Cancel closes the preview; nothing changes", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        const before = ctx.storage.snapshot();
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Cancel");
        assert.equal(ctx.$("importPanel").hidden, true);
        assert.equal(ctx.doc.activeElement, ctx.$("importButton"));
        assert.deepEqual(ctx.storage.snapshot(), before);
    });

    test("“Download my current library first” exports the current library", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Download my current library first");
        assert.deepEqual(JSON.parse(ctx.win.downloads.at(-1).text).library.books.map((b) => b.title), ["Persuasion", "Emma"]);
        assert.equal(ctx.$("importPanel").hidden, false, "the preview stays");
    });

    test("the search and filter stay, and work on the imported books", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.clickFilter("read");
        await ctx.typeSearch("austen");
        assert.deepEqual(ctx.cardTitles(), ["Persuasion"]);
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Replace my library");
        assert.equal(ctx.$("authorInput").value, "austen");
        assert.deepEqual(ctx.pressedFilters(), ["read"]);
        assert.deepEqual(ctx.cardTitles(), ["Old Favourite"], "the imported Read book by Austen");
        await ctx.typeSearch("dune");
        assert.deepEqual(ctx.cardTitles(), ["Dune"]);
        await ctx.clickFilter("unread");
        assert.equal(ctx.emptyText(), "No unread books match “dune”.");
        ctx.$("resetSearchButton").click();
        await settle();
        assert.equal(ctx.cardTitles().length, 3);
    });

    test("an edit in progress is closed by an import (the book may be gone)", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.clickCard(ctx.cardIds()[0], "edit");
        assert.equal(ctx.$("addBookButton").textContent, "Save Changes");
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Replace my library");
        assert.equal(ctx.$("addBookButton").textContent, "Add Book");
        assert.equal(ctx.formValues().title, "");
    });

    test("imported text is shown as text only", async () => {
        const backup = await exportedBackup();
        const hostile = `<img src=x onerror="alert(1)">`;
        const ctx = await page();
        await ctx.choose(fakeFile(edited(backup.data, (d) => { d.library.books[2].title = hostile; }), `${hostile}.json`));
        assert.match(ctx.panelText(), /File: <img src=x/);
        await ctx.clickPanel("Replace my library");
        assert.ok(ctx.cardTitles().includes(hostile));
        assert.deepEqual(ctx.doc.body.query({ tag: "img" }).map((n) => n.getAttribute("src")), ["images/IMG_7542.jpeg"], "only the approved homepage photo");
    });
});

describe("refused files", () => {
    async function refusedWith(text, options = {}) {
        const ctx = await page();
        const before = ctx.storage.snapshot();
        await ctx.choose(fakeFile(text, options.name, options.extra));
        assert.equal(ctx.$("importPanel").hidden, false);
        assert.match(ctx.$("importPanel").getAttribute("class"), /import-error/);
        assert.match(ctx.panelText(), /Nothing was imported, and your library wasn't changed\./);
        assert.deepEqual(ctx.panelButtons(), ["Choose another file", "Close"]);
        assert.deepEqual(ctx.storage.snapshot(), before);
        return ctx;
    }

    test("not a backup, in plain words", async () => {
        const ctx = await refusedWith("hello");
        assert.match(ctx.panelText(), /That file isn't a library backup\./);
    });

    test("invalid books are listed (at most five, then a count)", async () => {
        const backup = await exportedBackup();
        const text = edited(backup.data, (d) => {
            for (let i = 0; i < 7; i++) d.library.books.push({ ...d.library.books[2], id: `extra-${i}`, rating: 9 });
        });
        const ctx = await refusedWith(text);
        assert.match(ctx.panelText(), /Some books in that backup aren't valid\./);
        const items = ctx.$("importPanel").query({ tag: "li" }).map((li) => li.textContent);
        assert.equal(items.length, 6);
        assert.match(items[0], /^Book 4 \(“The Hobbit”\) has a rating that isn't a whole number from 1 to 5\.$/);
        assert.equal(items[5], "…and 2 more problems.");
    });

    test("a newer version explains what to do", async () => {
        const backup = await exportedBackup();
        const ctx = await refusedWith(edited(backup.data, (d) => { d.schemaVersion = 3; }));
        assert.match(ctx.panelText(), /made by a newer version of Lily's Library\..*Reload the page/);
    });

    test("too large, or unreadable", async () => {
        const big = await refusedWith("{}", { extra: { size: 50 * 1024 * 1024 } });
        assert.match(big.panelText(), /too large/);
        const unreadable = await refusedWith("{}", { extra: { text: async () => { throw new Error("gone"); } } });
        assert.match(unreadable.panelText(), /couldn't be opened/);
    });

    test("“Choose another file” opens the chooser again; Close hides the panel", async () => {
        const ctx = await refusedWith("hello");
        let opened = 0;
        ctx.$("importFileInput").addEventListener("click", () => { opened += 1; });
        await ctx.clickPanel("Choose another file");
        assert.equal(opened, 1);
        await ctx.clickPanel("Close");
        assert.equal(ctx.$("importPanel").hidden, true);
    });

    test("after a refused file, a valid one can still be imported", async () => {
        const backup = await exportedBackup();
        const ctx = await refusedWith("hello");
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Replace my library");
        assert.deepEqual(storedBooks(ctx.storage), backup.data.library.books);
    });
});

describe("replacement safety on the page", () => {
    test("the safety backup can't be saved: nothing replaced, explained, with a way to download a backup", async () => {
        const backup = await exportedBackup();
        const storage = new MemoryStorage({ onSet: ({ key }) => (key.startsWith(KEY_PREFIXES.PRE_RESTORE) ? quotaError() : undefined) });
        const ctx = await page({ storage });
        const books = ctx.storage.getItem(KEYS.BOOKS);
        await ctx.choose(fakeFile(backup.text));
        await ctx.clickPanel("Replace my library");
        assert.equal(ctx.storage.getItem(KEYS.BOOKS), books);
        const message = ctx.messageTexts().find((t) => t.startsWith("Nothing was changed. A safety copy"));
        assert.ok(message, ctx.messageTexts().join(" | "));
        assert.deepEqual(ctx.cardTitles(), ["Persuasion", "Emma"]);
        assert.ok(ctx.$("messages").query({ tag: "button" }).some((b) => b.textContent === "Download a backup"));
    });

    test("another tab changed the library after the preview: nothing replaced; the preview asks again with the new count", async () => {
        const backup = await exportedBackup();
        const ctx = await page();
        await ctx.choose(fakeFile(backup.text));
        // Another tab adds a book (the storage event has not arrived yet).
        const other = await startOn({ storage: ctx.storage, tabId: "tab-other" });
        await other.addViaForm({ title: "Mansfield Park", author: "Jane Austen", status: "unread" });
        const before = ctx.storage.snapshot();
        await ctx.clickPanel("Replace my library");
        assert.deepEqual(ctx.storage.snapshot(), before);
        assert.match(ctx.panelText(), /Your library changed in another tab, so nothing was replaced\. Please check the details again\./);
        assert.match(ctx.panelText(), /current library \(3 books\)/);
        assert.ok(ctx.cardTitles().includes("Mansfield Park"));
        await ctx.clickPanel("Replace my library");
        assert.deepEqual(storedBooks(ctx.storage), backup.data.library.books, "the second confirmation goes through");
    });

    test("a read-only library: Import is disabled and explained; Export still works", async () => {
        const ctx = await page();
        const storage = new MemoryStorage({ data: ctx.storage.snapshot(), onSet: ({ key }) => (key === KEYS.LEASE ? quotaError() : undefined) });
        const ro = await startOn({ storage, locks: null, tabId: "tab-ro" });
        assert.equal(ro.app.store.getState().status, "read-only");
        assert.equal(ro.$("importButton").disabled, true);
        assert.equal(ro.$("importHint").textContent, "Importing is available when your library is saving normally.");
        assert.equal(ro.$("exportButton").disabled, false);
        const backup = await exportedBackup();
        const result = await ro.app.controller.chooseImportFile(fakeFile(backup.text));
        assert.equal(result, undefined, "the controller refuses too");
        assert.equal(ro.$("importPanel").hidden, true);
    });
});

describe("keyboard and labels", () => {
    test("real buttons, a labelled file input out of the tab order, a focusable panel", async () => {
        const ctx = await page();
        for (const id of ["exportButton", "importButton"]) assert.equal(ctx.$(id).getAttribute("type"), "button", id);
        const input = ctx.$("importFileInput");
        assert.equal(input.getAttribute("type"), "file");
        assert.equal(input.getAttribute("accept"), ".json,application/json");
        assert.equal(input.getAttribute("tabindex"), "-1", "reached through the Import button instead");
        assert.ok(ctx.doc.documentElement.query({ tag: "label" }).some((l) => l.getAttribute("for") === "importFileInput"));
        assert.equal(ctx.$("importPanel").getAttribute("tabindex"), "-1");
        assert.equal(ctx.$("backupNote").getAttribute("role"), "status");
    });
});
