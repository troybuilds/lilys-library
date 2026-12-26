// Event wiring: forms and delegated buttons reach the controller with the
// book's stable ID; disabled buttons do nothing; listeners can be removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bindEvents, actionTarget } from "../js/events.js";
import { createDomView, bookCardNode, el } from "../js/render.js";
import { indexDocument } from "./support/fakeDom.js";

function recordingController() {
    const calls = [];
    return {
        calls,
        submitForm: (values) => calls.push(["submitForm", values]),
        cancelEdit: () => calls.push(["cancelEdit"]),
        search: (q) => calls.push(["search", q]),
        handleAction: (name, data) => calls.push(["handleAction", name, data])
    };
}

function setup() {
    const doc = indexDocument();
    const view = createDomView(doc);
    const controller = recordingController();
    const unbind = bindEvents(view, controller);
    return { doc, view, controller, unbind, $: (id) => doc.getElementById(id) };
}

const CARD = {
    id: "book-7", title: "T", author: "A", series: "S", genre: "G", status: "Read", rating: "4/5", lastRead: "x",
    favorite: false, favoriteLabel: "f", editLabel: "e", deleteLabel: "d", pending: false, disabled: false
};

test("submitting the book form sends the form values and prevents the page reload", () => {
    const { $, controller, view } = setup();
    view.fillForm({ title: "Dune", author: "Frank Herbert", status: "read", rating: "5" });
    const allowed = $("bookForm").submit();
    assert.equal(allowed, false, "default (page reload) prevented");
    assert.deepEqual(controller.calls, [["submitForm", { title: "Dune", author: "Frank Herbert", series: "", genre: "", status: "read", rating: "5", lastRead: "" }]]);
});

test("the Add button submits the form; Cancel cancels the edit", () => {
    const { $, controller } = setup();
    $("addBookButton").click();
    $("cancelButton").click();
    assert.deepEqual(controller.calls.map((c) => c[0]), ["submitForm", "cancelEdit"]);
});

test("search: the button and Enter (form submit) send the search text", () => {
    const { $, controller } = setup();
    $("authorInput").value = "tolkien";
    $("searchButton").click();
    $("searchForm").submit();
    assert.deepEqual(controller.calls, [["search", "tolkien"], ["search", "tolkien"]]);
});

test("card buttons send their action with the book's ID (not a position)", () => {
    const { doc, $, controller } = setup();
    $("results").replaceChildren(bookCardNode(doc, CARD), bookCardNode(doc, { ...CARD, id: "book-3" }));
    const buttons = $("results").query({ attr: ["data-id", "book-3"] });
    for (const button of buttons) button.click();
    assert.deepEqual(controller.calls, [
        ["handleAction", "favorite", { id: "book-3" }],
        ["handleAction", "edit", { id: "book-3" }],
        ["handleAction", "delete", { id: "book-3" }]
    ]);
});

test("disabled buttons do nothing", () => {
    const { doc, $, controller } = setup();
    $("results").replaceChildren(bookCardNode(doc, { ...CARD, disabled: true }));
    for (const button of $("results").query({ tag: "button" })) button.click();
    // A click event dispatched directly on a disabled button is ignored too.
    const button = $("results").query({ tag: "button" })[0];
    button.dispatchEvent({ type: "click", bubbles: true, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(controller.calls, []);
});

test("banner and message buttons are delegated too", () => {
    const { doc, $, controller } = setup();
    $("statusBanner").replaceChildren(el(doc, "button", { type: "button", "data-action": "retry" }, ["Try again"]));
    $("messages").replaceChildren(el(doc, "div", {}, [el(doc, "button", { type: "button", "data-action": "dismiss", "data-id": "4" }, ["×"])]));
    $("statusBanner").children[0].click();
    $("messages").children[0].children[0].click();
    assert.deepEqual(controller.calls, [["handleAction", "retry", { id: null }], ["handleAction", "dismiss", { id: "4" }]]);
});

test("clicks outside any action button are ignored", () => {
    const { doc, $, controller } = setup();
    $("results").replaceChildren(bookCardNode(doc, CARD));
    $("results").children[0].query({ tag: "h3" })[0].click();
    $("results").click();
    assert.deepEqual(controller.calls, []);
});

test("actionTarget finds the button from a nested element, never beyond the region", () => {
    const doc = indexDocument();
    const region = doc.getElementById("results");
    const inner = el(doc, "span", {}, ["x"]);
    const button = el(doc, "button", { "data-action": "edit", "data-id": "b" }, [inner]);
    region.replaceChildren(button);
    assert.equal(actionTarget(inner, region), button);
    const outside = el(doc, "div", { "data-action": "edit" }, [region]);
    assert.equal(actionTarget(region, region), null, "the region's ancestors are not searched");
    void outside;
});

test("unbinding removes every listener", () => {
    const { $, controller, unbind, doc } = setup();
    unbind();
    $("addBookButton").click();
    $("searchButton").click();
    $("results").replaceChildren(bookCardNode(doc, CARD));
    $("results").query({ tag: "button" })[0].click();
    assert.deepEqual(controller.calls, []);
});
