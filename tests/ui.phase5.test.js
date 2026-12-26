// Phase 5 units: event wiring for Export/Import, the Backup & Restore view
// model in every store state, and the wording of every refusal.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { bindEvents } from "../js/events.js";
import { createDomView, el } from "../js/render.js";
import { backupPanel, canExport, canImport, ACTIONS } from "../js/view.js";
import { backupFileError, restoreErrorMessage, BACKUP_FILE_ERRORS } from "../js/text.js";
import { indexDocument, fireEvent } from "./support/fakeDom.js";
import { frozenCopy } from "./helpers.js";

describe("event wiring", () => {
    function setup() {
        const doc = indexDocument();
        const view = createDomView(doc);
        const calls = [];
        const controller = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
        const unbind = bindEvents(view, controller);
        return { doc, view, calls, unbind, $: (id) => doc.getElementById(id) };
    }

    test("Export and Import buttons call the controller", () => {
        const { $, calls } = setup();
        $("exportButton").click();
        $("importButton").click();
        assert.deepEqual(calls.map((c) => c[0]), ["exportLibrary", "chooseImport"]);
    });

    test("a chosen file is handed over once, and the chooser is emptied for the next choice", () => {
        const { $, calls } = setup();
        const file = { name: "b.json", size: 2, text: async () => "{}" };
        $("importFileInput").files = [file];
        $("importFileInput").value = "C:\\fakepath\\b.json";
        fireEvent($("importFileInput"), "change");
        assert.deepEqual(calls, [["chooseImportFile", file]]);
        assert.equal($("importFileInput").value, "");
        $("importFileInput").files = [];
        fireEvent($("importFileInput"), "change");
        assert.equal(calls.length, 1, "no file, no call");
    });

    test("buttons in the import panel are delegated by data-action", () => {
        const { doc, $, calls } = setup();
        $("importPanel").replaceChildren(el(doc, "button", { type: "button", "data-action": "confirm-import" }, ["Replace my library"]));
        $("importPanel").query({ tag: "button" })[0].click();
        assert.deepEqual(calls, [["handleAction", "confirm-import", { id: null }]]);
    });

    test("unbinding removes them", () => {
        const { $, calls, unbind } = setup();
        unbind();
        $("exportButton").click();
        $("importButton").click();
        fireEvent($("importFileInput"), "change");
        assert.deepEqual(calls, []);
    });
});

describe("Backup & Restore view model", () => {
    const snapshot = (overrides = {}) => ({
        status: "ready", mode: "persistent", revision: 3, library: { books: [{ id: "a" }, { id: "b" }] }, notices: [],
        recovery: null, memorySessionAvailable: false, unfinishedSave: null, heartCount: 0, ...overrides
    });
    const state = (snap = snapshot(), extra = {}) => frozenCopy({
        snapshot: snap, query: "", filter: "all", lastSaved: null, editing: null, formErrors: {}, messages: [],
        saving: false, flow: null, backupDownloaded: false, today: "2026-12-25", importPreview: null, importError: null, backupNote: null, ...extra
    });

    test("which states allow Export and Import", () => {
        const cases = [
            ["ready", "persistent", true, true],
            ["read-only", "persistent", true, false],
            ["unavailable", "persistent", true, false],
            ["ready", "memory", true, false],
            ["loading", "persistent", false, false],
            ["busy", "persistent", false, false],
            ["recovery", "persistent", false, false],
            ["newer-version", "persistent", false, false]
        ];
        for (const [status, mode, exportable, importable] of cases) {
            const s = state(snapshot({ status, mode }));
            assert.deepEqual([canExport(s), canImport(s)], [exportable, importable], `${status}/${mode}`);
        }
        assert.equal(canImport(state(snapshot(), { saving: true })), false, "not while saving");
        assert.equal(backupPanel(state(snapshot(), { saving: true })).exportDisabled, true);
    });

    test("a hint says why Import is unavailable", () => {
        assert.equal(backupPanel(state()).hint, null);
        assert.equal(backupPanel(state(snapshot({ status: "read-only" }))).hint, "Importing is available when your library is saving normally.");
        assert.equal(backupPanel(state(snapshot({ mode: "memory" }))).hint, "Importing isn't available while changes are kept in memory only.");
        assert.equal(backupPanel(state(snapshot({ status: "loading" }))).hint, null);
    });

    test("the preview's Replace button is disabled when importing becomes unavailable", () => {
        const preview = { fileName: "f.json", text: "{}", revision: 3, summary: { exportedAt: "2026-12-24T10:00:00.000Z", books: 1, read: 0, unread: 1, favorites: 0, hearts: 0, unrecognized: 0, booksWithExtra: 0, preservedFields: [] } };
        const ready = backupPanel(state(snapshot(), { importPreview: preview })).panel;
        assert.equal(ready.actions.find((a) => a.action === ACTIONS.CONFIRM_IMPORT).disabled, false);
        assert.match(ready.warning, /current library \(2 books\) with the 1 book in this file/);
        const readOnly = backupPanel(state(snapshot({ status: "read-only" }), { importPreview: preview })).panel;
        assert.equal(readOnly.actions.find((a) => a.action === ACTIONS.CONFIRM_IMPORT).disabled, true);
    });

    test("an error replaces any preview", () => {
        const panel = backupPanel(state(snapshot(), { importPreview: { summary: {} }, importError: { fileName: "x", error: "not-json", problems: [] } })).panel;
        assert.equal(panel.kind, "error");
        assert.equal(panel.title, "That file isn't a library backup.");
    });
});

describe("wording", () => {
    test("every refusal from parseBackup has a heading and an explanation", () => {
        for (const code of ["too-large", "unreadable", "not-json", "legacy-list", "not-a-backup", "newer-version", "unsupported-version", "missing-parts", "invalid-books", "invalid-hearts", "inconsistent"]) {
            const message = backupFileError(code);
            assert.ok(message.title.length > 0 && message.text.length > 0, code);
            assert.equal(message, BACKUP_FILE_ERRORS[code]);
        }
        assert.equal(backupFileError("something-new").title, "That file can't be imported.");
    });

    test("restore refusals: explained by the panel, or by a message that says nothing changed", () => {
        assert.equal(restoreErrorMessage({ error: "invalid-backup" }, "ready"), null);
        assert.equal(restoreErrorMessage({ error: "conflict", conflict: { code: "library-changed" } }, "ready"), null);
        const safety = restoreErrorMessage({ error: "safety-backup-failed", detail: "quota" }, "ready");
        assert.match(safety.text, /^Nothing was changed\./);
        assert.deepEqual(safety.actions, [{ action: "download-backup", label: "Download a backup" }]);
        assert.match(restoreErrorMessage({ error: "memory-session" }, "ready").text, /Nothing was changed/);
        assert.match(restoreErrorMessage({ error: "conflict", conflict: { code: "busy" } }, "ready").text, /another tab/);
        assert.match(restoreErrorMessage({ error: "quota", stage: "books" }, "ready").text, /storage is full/);
        assert.match(restoreErrorMessage({ error: "failed", incomplete: true }, "read-only").text, /Reload your library/);
    });
});
