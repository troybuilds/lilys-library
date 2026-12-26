// Rendering: user-provided values only ever become text; regions keep focus.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { el, bookCardNode, createDomView, FIELD_INPUTS, FIELD_ERRORS } from "../js/render.js";
import { buildViewModel } from "../js/view.js";
import { FakeDocument, indexDocument } from "./support/fakeDom.js";
import { frozenCopy } from "./helpers.js";

const HOSTILE = [
    "<img src=x onerror=alert(1)>",
    "<script>alert('x')</script>",
    "\"><svg onload=alert(1)>",
    "&lt;b&gt;bold&lt;/b&gt; & \"quotes\" 'single'",
    "javascript:alert(1)",
    "{{constructor.constructor('alert(1)')()}}",
    "‮RTL override ⁦ zero-width​ text",
    "__proto__"
];

function book(overrides = {}) {
    return {
        id: "b-1", title: "Piranesi", author: "Susanna Clarke", series: "", genre: "", status: "read", rating: 5,
        lastRead: "2026-05-09", favorite: false, createdAt: "2026-12-20T18:00:00.000Z", updatedAt: "2026-12-20T18:00:00.000Z",
        ...overrides
    };
}

function vmFor(books, extra = {}) {
    return buildViewModel(frozenCopy({
        snapshot: { status: "ready", mode: "persistent", library: { books }, notices: [], recovery: null, memorySessionAvailable: false, unfinishedSave: null },
        query: "", editing: null, formErrors: {}, messages: [], saving: false, flow: null, backupDownloaded: false, today: "2026-12-20",
        ...extra
    }));
}

const allElements = (doc) => doc.documentElement.findAll(() => true);

describe("safe rendering of user-provided values", () => {
    test("hostile titles, authors, series and genres render as exact text and create no elements", () => {
        for (const value of HOSTILE) {
            const doc = indexDocument();
            const view = createDomView(doc);
            const before = allElements(doc).length;
            view.render(vmFor([book({ title: value, author: value, series: value, genre: value })]));
            const card = doc.getElementById("results").query({ tag: "article" })[0];
            assert.equal(card.query({ tag: "h3" })[0].textContent, value);
            const details = card.query({ tag: "p" }).map((p) => p.textContent);
            assert.ok(details.includes(`Author: ${value}`));
            assert.ok(details.includes(`Series: ${value}`));
            assert.ok(details.includes(`Genre: ${value}`));
            for (const tag of ["script", "svg"]) assert.equal(doc.body.query({ tag }).length, 0, `${value}: no <${tag}>`);
            assert.deepEqual(doc.body.query({ tag: "img" }).map((n) => n.getAttribute("src")), ["images/IMG_7542.jpeg"], `${value}: no <img> but the approved homepage photo`);
            for (const node of allElements(doc)) {
                for (const name of node.attributes.keys()) assert.ok(!name.startsWith("on"), `no ${name} attribute`);
            }
            // One article with its fixed structure; nothing else appeared.
            assert.equal(doc.getElementById("results").children.length, 1);
            const tags = new Set(card.findAll(() => true).map((n) => n.tagName));
            assert.deepEqual([...tags].sort(), ["BUTTON", "DIV", "H3", "P", "STRONG"]);
            assert.equal(allElements(doc).length, before - 1 + 1 + card.findAll(() => true).length, "only the card replaced the placeholder");
            // The accessible labels hold the text too, as attribute values.
            const favorite = card.query({ attr: ["data-action", "favorite"] })[0];
            assert.equal(favorite.getAttribute("aria-label"), `Add ${value} to favorites`);
        }
    });

    test("a hostile book ID is only ever an attribute value", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        const id = "\" onclick=\"alert(1)";
        view.render(vmFor([book({ id })]));
        const card = doc.getElementById("results").query({ tag: "article" })[0];
        assert.equal(card.getAttribute("data-book-id"), id);
        assert.equal(card.getAttribute("onclick"), null);
        assert.equal(card.query({ attr: ["data-action", "edit"] })[0].getAttribute("data-id"), id);
    });

    test("hostile message and banner texts stay text", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        const vm = vmFor([], { messages: [{ id: 1, tone: "info", text: HOSTILE[0] }] });
        view.render({ ...vm, banner: { tone: "warning", title: HOSTILE[1], body: [HOSTILE[2]], actions: [{ action: "retry", label: HOSTILE[0] }] } });
        assert.equal(doc.getElementById("statusBanner").query({ tag: "h2" })[0].textContent, HOSTILE[1]);
        assert.equal(doc.getElementById("statusBanner").query({ tag: "button" })[0].textContent, HOSTILE[0]);
        assert.match(doc.getElementById("messages").textContent, /<img src=x/);
        assert.deepEqual(doc.body.query({ tag: "img" }).map((n) => n.getAttribute("src")), ["images/IMG_7542.jpeg"], "only the approved homepage photo");
        assert.equal(doc.body.query({ tag: "script" }).length, 0);
    });

    test("el() refuses event-handler and other non-allowlisted attributes", () => {
        const doc = new FakeDocument();
        for (const name of ["onclick", "onload", "href", "src", "style", "srcdoc", "formaction"]) {
            assert.throws(() => el(doc, "button", { [name]: "x" }), /does not set the attribute/, name);
        }
        const node = el(doc, "button", { type: "button", "data-action": "x", "aria-label": "y", disabled: true, hidden: false }, ["<b>text</b>"]);
        assert.equal(node.textContent, "<b>text</b>");
        assert.equal(node.children.length, 0, "strings become text nodes, never elements");
        assert.equal(node.getAttribute("disabled"), "");
        assert.equal(node.hasAttribute("hidden"), false);
    });

    test("the fake DOM's HTML parsers are guarded (so the tests above would catch innerHTML use)", () => {
        const doc = new FakeDocument();
        const node = doc.createElement("div");
        assert.throws(() => { node.innerHTML = "<b>x</b>"; }, /TEST GUARD/);
        assert.throws(() => node.insertAdjacentHTML("beforeend", "x"), /TEST GUARD/);
        assert.throws(() => doc.write("x"), /TEST GUARD/);
        assert.throws(() => node.setAttribute("onclick", "x"), /TEST GUARD/);
    });
});

describe("book cards", () => {
    test("v1 layout: title, details, then favorite / edit / delete addressed by ID", () => {
        const doc = new FakeDocument();
        const [card] = vmFor([book({ favorite: true, series: "Standalone?" })]).results.cards;
        const node = bookCardNode(doc, card);
        assert.equal(node.getAttribute("data-book-id"), "b-1");
        assert.deepEqual(node.query({ tag: "p" }).map((p) => p.textContent), [
            "Author: Susanna Clarke", "Series: Standalone?", "Genre: Not recorded", "Read Status: Read",
            "⭐ Rating: 5/5", "📅 Last Read: May 9, 2026"
        ]);
        const buttons = node.query({ tag: "button" });
        assert.deepEqual(buttons.map((b) => [b.getAttribute("data-action"), b.getAttribute("data-id"), b.textContent]), [
            ["favorite", "b-1", "❤️"], ["edit", "b-1", "✏️ Edit"], ["delete", "b-1", "🗑 Delete"]
        ]);
        assert.equal(buttons[0].getAttribute("aria-pressed"), "true");
        assert.ok(buttons.every((b) => b.getAttribute("type") === "button"));
    });

    test("pending (journaled) books carry a visible 'Not saved yet' badge", () => {
        const doc = new FakeDocument();
        const node = bookCardNode(doc, { ...vmFor([book()]).results.cards[0], pending: true });
        assert.match(node.getAttribute("class"), /pending/);
        assert.equal(node.query({ tag: "p" })[0].textContent, "Not saved yet");
    });
});

describe("createDomView", () => {
    test("needs every element it uses (lists what is missing)", () => {
        assert.throws(() => createDomView(new FakeDocument()), /missing: statusBanner, messages/);
    });

    test("form errors: shown next to the field, aria-invalid set, cleared again", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        view.render(vmFor([], { formErrors: { rating: "Pick a rating.", form: "Something else." } }));
        assert.equal(doc.getElementById(FIELD_ERRORS.rating).textContent, "Pick a rating.");
        assert.equal(doc.getElementById(FIELD_ERRORS.rating).hidden, false);
        assert.equal(doc.getElementById(FIELD_INPUTS.rating).getAttribute("aria-invalid"), "true");
        assert.equal(doc.getElementById("formError").textContent, "Something else.");
        view.render(vmFor([]));
        assert.equal(doc.getElementById(FIELD_ERRORS.rating).hidden, true);
        assert.equal(doc.getElementById(FIELD_INPUTS.rating).getAttribute("aria-invalid"), null);
        assert.equal(doc.getElementById("formError").hidden, true);
    });

    test("edit mode: heading, button label, cancel shown; disabled form disables every control", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        view.render(vmFor([book()], { editing: { id: "b-1", updatedAt: book().updatedAt } }));
        assert.equal(doc.getElementById("formHeading").textContent, "Edit a Book");
        assert.equal(doc.getElementById("addBookButton").textContent, "Save Changes");
        assert.equal(doc.getElementById("cancelButton").hidden, false);
        view.render(vmFor([book()], { saving: true }));
        for (const id of Object.values(FIELD_INPUTS)) assert.equal(doc.getElementById(id).disabled, true, id);
        assert.equal(doc.getElementById("addBookButton").disabled, true);
        assert.equal(doc.getElementById(FIELD_INPUTS.lastRead).getAttribute("max"), "2026-12-20");
    });

    test("readForm / fillForm / resetForm round-trip the v1 fields", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        const values = { title: "T", author: "A", series: "S", genre: "G", status: "read", rating: "4", lastRead: "2026-05-09" };
        view.fillForm(values);
        assert.deepEqual(view.readForm(), values);
        view.fillForm({ title: "Only title", rating: null });
        assert.deepEqual(view.readForm(), { title: "Only title", author: "", series: "", genre: "", status: "unread", rating: "", lastRead: "" });
        view.resetForm();
        assert.equal(view.readForm().title, "");
    });

    test("unchanged regions are not rebuilt; a rebuilt list keeps keyboard focus on the same book's button", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        const books = [book(), book({ id: "b-2", title: "Dune" })];
        view.render(vmFor(books));
        const firstCard = doc.getElementById("results").children[0];
        view.render(vmFor(books));
        assert.equal(doc.getElementById("results").children[0], firstCard, "same nodes: not rebuilt");

        const favorite = () => doc.getElementById("results").query({ attr: ["data-id", "b-2"] }).find((b) => b.getAttribute("data-action") === "favorite");
        favorite().focus();
        view.render(vmFor([book(), book({ id: "b-2", title: "Dune", favorite: true })]));
        assert.notEqual(doc.getElementById("results").children[0], firstCard, "rebuilt");
        assert.equal(doc.activeElement, favorite(), "focus stays on Dune's favorite button");
        assert.equal(favorite().getAttribute("aria-pressed"), "true");
    });

    test("the banner is hidden when there is none, and shows its tone", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        view.render(vmFor([]));
        assert.equal(doc.getElementById("statusBanner").hidden, true);
        view.render(buildViewModel(frozenCopy({
            snapshot: { status: "busy", mode: "persistent", library: { books: [] }, notices: [] },
            query: "", editing: null, formErrors: {}, messages: [], saving: false, flow: null, today: "2026-12-20"
        })));
        assert.equal(doc.getElementById("statusBanner").hidden, false);
        assert.equal(doc.getElementById("statusBanner").getAttribute("class"), "status-banner tone-info");
    });

    test("announce() updates the polite live region", () => {
        const doc = indexDocument();
        const view = createDomView(doc);
        view.announce("Added “Dune”.");
        assert.equal(doc.getElementById("announcer").textContent, "Added “Dune”.");
        assert.equal(doc.getElementById("announcer").getAttribute("aria-live"), "polite");
    });
});
