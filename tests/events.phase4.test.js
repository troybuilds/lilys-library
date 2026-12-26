// Phase 4 event wiring: typing searches as you go (waiting for input-method
// composition), Escape and the Clear button clear the search, the status
// filter buttons set the filter, and the note's buttons are delegated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bindEvents } from "../js/events.js";
import { createDomView, el } from "../js/render.js";
import { indexDocument, fireEvent } from "./support/fakeDom.js";

function setup() {
    const doc = indexDocument();
    const view = createDomView(doc);
    const calls = [];
    const controller = {
        submitForm: () => calls.push(["submitForm"]),
        cancelEdit: () => calls.push(["cancelEdit"]),
        search: (q) => calls.push(["search", q]),
        clearSearch: () => calls.push(["clearSearch"]),
        setFilter: (f) => calls.push(["setFilter", f]),
        resetSearch: () => calls.push(["resetSearch"]),
        handleAction: (name, data) => calls.push(["handleAction", name, data])
    };
    const unbind = bindEvents(view, controller);
    return { doc, view, calls, unbind, $: (id) => doc.getElementById(id) };
}

test("each input event searches the current text", () => {
    const { $, calls } = setup();
    for (const text of ["d", "du", "dun"]) {
        $("authorInput").value = text;
        fireEvent($("authorInput"), "input");
    }
    assert.deepEqual(calls, [["search", "d"], ["search", "du"], ["search", "dun"]]);
});

test("while an input method composes, the search waits for the finished text", () => {
    const { $, calls } = setup();
    $("authorInput").value = "に";
    fireEvent($("authorInput"), "input", { isComposing: true });
    assert.deepEqual(calls, []);
    $("authorInput").value = "日本";
    fireEvent($("authorInput"), "compositionend");
    assert.deepEqual(calls, [["search", "日本"]]);
});

test("Escape clears a typed search (and only then takes the key)", () => {
    const { $, calls } = setup();
    assert.equal(fireEvent($("authorInput"), "keydown", { key: "Escape" }), true, "empty box: Escape is left alone");
    $("authorInput").value = "dune";
    assert.equal(fireEvent($("authorInput"), "keydown", { key: "Enter" }), true);
    assert.equal(fireEvent($("authorInput"), "keydown", { key: "Escape" }), false);
    assert.deepEqual(calls, [["clearSearch"]]);
});

test("the Clear button clears the search without submitting the form", () => {
    const { $, calls } = setup();
    assert.equal($("clearSearchButton").getAttribute("type"), "button");
    $("clearSearchButton").hidden = false;
    $("clearSearchButton").click();
    assert.deepEqual(calls, [["clearSearch"]], "no search submit");
});

test("Reset search & filters resets without submitting the form", () => {
    const { $, calls } = setup();
    assert.equal($("resetSearchButton").getAttribute("type"), "button");
    $("resetSearchButton").click();
    assert.deepEqual(calls, [["resetSearch"]]);
});

test("filter buttons set the filter and never submit the search form", () => {
    const { $, calls } = setup();
    const buttons = $("statusFilter").query({ tag: "button" });
    assert.deepEqual(buttons.map((b) => b.getAttribute("type")), ["button", "button", "button"]);
    for (const value of ["read", "unread", "all"]) $("statusFilter").query({ attr: ["data-filter", value] })[0].click();
    assert.deepEqual(calls, [["setFilter", "read"], ["setFilter", "unread"], ["setFilter", "all"]]);
});

test("a click on the filter group's background, or a disabled filter, does nothing", () => {
    const { $, calls } = setup();
    $("statusFilter").click();
    const read = $("statusFilter").query({ attr: ["data-filter", "read"] })[0];
    read.disabled = true;
    fireEvent(read, "click");
    assert.deepEqual(calls, []);
});

test("buttons in the note and in the empty results are delegated by data-action", () => {
    const { doc, $, calls } = setup();
    $("searchNote").replaceChildren(el(doc, "button", { type: "button", "data-action": "clear-filter" }, ["Show all books"]));
    $("results").replaceChildren(el(doc, "button", { type: "button", "data-action": "clear-search" }, ["Clear search"]));
    $("searchNote").query({ tag: "button" })[0].click();
    $("results").query({ tag: "button" })[0].click();
    assert.deepEqual(calls, [["handleAction", "clear-filter", { id: null }], ["handleAction", "clear-search", { id: null }]]);
});

test("unbinding removes the new listeners too", () => {
    const { $, calls, unbind } = setup();
    unbind();
    $("authorInput").value = "x";
    fireEvent($("authorInput"), "input");
    fireEvent($("authorInput"), "keydown", { key: "Escape" });
    $("clearSearchButton").click();
    $("resetSearchButton").click();
    $("statusFilter").query({ attr: ["data-filter", "read"] })[0].click();
    assert.deepEqual(calls, []);
});
