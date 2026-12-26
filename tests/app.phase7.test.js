// Phase 7 on the real page: the new structure (header, main, skip link, the
// library section, Backup & Restore after the books) works with every earlier
// feature, and the keyboard reading order follows the page. Every store
// snapshot is deep-frozen.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { assertNoLegacyViolations } from "./support/memoryStorage.js";
import { startOn, settle } from "./support/appHelpers.js";
import { fireEvent } from "./support/fakeDom.js";
import { exportedBackup } from "./support/backupHelpers.js";
import { FIELD_INPUTS } from "../js/render.js";

after(() => assertNoLegacyViolations());

const PIRANESI = { title: "Piranesi", author: "Susanna Clarke", status: "read", rating: "5" };
const EMMA = { title: "Emma", author: "Jane Austen", status: "unread" };
const LONG = { title: "Supercalifragilisticexpialidocious_and_an_extremely_long_unbroken_title", author: "A", status: "unread" };

const within = (node, ancestor) => {
    for (let n = node; n; n = n.parentNode) if (n === ancestor) return true;
    return false;
};

/** The keyboard-reachable elements in document order (hidden ones and tabindex=-1 left out). */
function tabOrder(doc) {
    const isHidden = (n) => {
        for (let p = n; p && p.tagName; p = p.parentNode) if (p.hasAttribute?.("hidden")) return true;
        return false;
    };
    return doc.body.findAll((n) => ["A", "BUTTON", "INPUT", "SELECT"].includes(n.tagName))
        .filter((n) => n.getAttribute("tabindex") !== "-1" && !n.disabled && !isHidden(n))
        .map((n) => n.getAttribute("id") ?? (n.getAttribute("data-action") ? `card:${n.getAttribute("data-action")}` : null) ?? n.getAttribute("data-filter") ?? n.tagName);
}

describe("structure after rendering", () => {
    test("rendered regions stay inside <main>; the cards are in the library section", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        await ctx.addViaForm(EMMA);
        const main = ctx.doc.body.query({ tag: "main" })[0];
        for (const id of ["statusBanner", "messages", "heartJar", "results", "importPanel"]) assert.ok(within(ctx.$(id), main), id);
        assert.equal(ctx.cards().length, 2);
        for (const card of ctx.cards()) assert.ok(within(card, ctx.$("library")));
        assert.ok(ctx.messageTexts().length > 0, "messages still render");
        assert.equal(ctx.$("heartJar").hidden, false);
    });

    test("the skip link's target exists and can take focus", async () => {
        const ctx = await startOn();
        const link = ctx.doc.body.query({ tag: "a" })[0];
        assert.equal(link.getAttribute("href"), "#library");
        const target = ctx.$("library");
        target.focus();
        assert.equal(ctx.doc.activeElement, target);
    });

    test("visible labels name each book field", async () => {
        const ctx = await startOn();
        const labels = ctx.doc.documentElement.query({ tag: "label" });
        for (const id of Object.values(FIELD_INPUTS)) {
            const label = labels.find((l) => l.getAttribute("for") === id);
            assert.ok(label && label.textContent.trim().length > 0, id);
            assert.ok(within(label, ctx.$("bookForm")), `${id}: label in the form`);
        }
    });
});

describe("keyboard reading order", () => {
    test("skip link, search, the book form, the books, then Backup & Restore", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        const order = tabOrder(ctx.doc);
        assert.equal(order[0], "A", "the skip link comes first");
        const at = (name) => {
            const i = order.indexOf(name);
            assert.ok(i >= 0, `${name} is reachable (order: ${order.join(", ")})`);
            return i;
        };
        const sequence = ["authorInput", "searchButton", "resetSearchButton", "all", "read", "unread",
            "newTitleInput", "newAuthorInput", "newSeriesInput", "newGenreInput", "newReadInput", "newRatingInput", "newLastReadInput",
            "addBookButton", "card:favorite", "card:edit", "card:delete", "exportButton", "importButton"];
        const positions = sequence.map(at);
        assert.deepEqual([...positions].sort((a, b) => a - b), positions, `in order: ${order.join(", ")}`);
        assert.ok(!order.includes("importFileInput"), "the file input stays out of the tab order");
        assert.ok(!order.includes("library"), "the skip target is not a tab stop");
    });
});

describe("earlier features in the new layout", () => {
    test("search, filter, edit and delete work unchanged", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        await ctx.addViaForm(EMMA);
        await ctx.typeSearch("emma");
        assert.deepEqual(ctx.cardTitles(), ["Emma"]);
        await ctx.typeSearch("");
        await ctx.clickFilter("read");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
        await ctx.clickFilter("all");
        const id = ctx.cardIds()[1];
        await ctx.clickCard(id, "edit");
        assert.equal(ctx.$("formHeading").textContent, "Edit a Book");
        ctx.fill({ title: "Emma (annotated)" });
        await ctx.submit();
        assert.deepEqual(ctx.cardTitles(), ["Piranesi", "Emma (annotated)"]);
        await ctx.clickCard(id, "delete");
        assert.deepEqual(ctx.cardTitles(), ["Piranesi"]);
    });

    test("a very long title renders as plain text in one card", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(LONG);
        assert.deepEqual(ctx.cardTitles(), [LONG.title]);
        assert.equal(ctx.cards()[0].getAttribute("class"), "book-card");
    });

    test("import from the Backup & Restore section after the books", async () => {
        const backup = await exportedBackup();
        const ctx = await startOn();
        await ctx.addViaForm(EMMA);
        assert.ok(within(ctx.$("importPanel"), ctx.$("backupSection")));
        ctx.$("importFileInput").files = [{ name: "backup.json", size: backup.text.length, text: async () => backup.text }];
        fireEvent(ctx.$("importFileInput"), "change");
        await settle();
        assert.equal(ctx.doc.activeElement, ctx.$("importPanel"), "focus moves to the preview");
        await ctx.clickRegionButton("importPanel", "Replace my library");
        assert.deepEqual(ctx.cardIds(), backup.data.library.books.map((b) => b.id));
    });

    test("card buttons keep their data-action (the delete styling relies on it)", async () => {
        const ctx = await startOn();
        await ctx.addViaForm(PIRANESI);
        const actions = ctx.cards()[0].query({ tag: "button" }).map((b) => b.getAttribute("data-action"));
        assert.deepEqual(actions, ["favorite", "edit", "delete"]);
    });
});
