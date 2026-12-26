// The view model: what the page shows for each store state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildViewModel, statusBanner, results, form, canEdit, recoveryFlow, ACTIONS } from "../js/view.js";
import { frozenCopy } from "./helpers.js";

const BOOK = {
    id: "b-1", title: "Piranesi", author: "Susanna Clarke", series: "", genre: "", status: "read", rating: 5,
    lastRead: "2026-05-09", favorite: true, createdAt: "2026-12-20T18:00:00.000Z", updatedAt: "2026-12-20T18:00:00.000Z"
};
const OLD = { ...BOOK, id: "b-2", title: "", author: "", series: "Mistborn", genre: "Fantasy", rating: null, lastRead: "", favorite: false };
const UNREAD = { ...BOOK, id: "b-3", title: "Dune", status: "unread", rating: null, lastRead: "", favorite: false };

function snapshot(overrides = {}) {
    return {
        status: "ready", mode: "persistent", library: { books: [BOOK, OLD, UNREAD] }, notices: [],
        recovery: null, memorySessionAvailable: false, unfinishedSave: null, heartCount: 0, ...overrides
    };
}
const appState = (snap = snapshot(), extra = {}) => frozenCopy({
    snapshot: snap, query: "", editing: null, formErrors: {}, messages: [], saving: false, flow: null,
    backupDownloaded: false, today: "2026-12-20", ...extra
});
const actionsOf = (banner) => banner.actions.map((a) => a.action);

describe("book cards", () => {
    test("show every field as text, with v1 labels and placeholders", () => {
        const [a, b, c] = results(appState()).cards;
        assert.deepEqual(
            { title: a.title, author: a.author, series: a.series, genre: a.genre, status: a.status, rating: a.rating, lastRead: a.lastRead, favorite: a.favorite },
            { title: "Piranesi", author: "Susanna Clarke", series: "Standalone", genre: "Not recorded", status: "Read", rating: "5/5", lastRead: "May 9, 2026", favorite: true }
        );
        assert.deepEqual([b.title, b.author, b.series, b.genre, b.rating, b.needsRating, b.lastRead], ["Untitled", "Unknown author", "Mistborn", "Fantasy", "Not rated", true, "Not Recorded"]);
        assert.deepEqual([c.status, c.rating, c.needsRating], ["Unread", "Not rated", false]);
    });

    test("cards carry the stable book ID and accessible labels", () => {
        const cards = results(appState()).cards;
        assert.deepEqual(cards.map((c) => c.id), ["b-1", "b-2", "b-3"]);
        assert.equal(cards[0].favoriteLabel, "Remove Piranesi from favorites");
        assert.equal(cards[2].favoriteLabel, "Add Dune to favorites");
        assert.equal(cards[1].editLabel, "Edit Untitled");
        assert.equal(cards[1].deleteLabel, "Delete Untitled");
    });

    test("the applied search filters; empty states differ for an empty library and no match", () => {
        assert.deepEqual(results(appState(snapshot(), { query: "dune" })).cards.map((c) => c.id), ["b-3"]);
        assert.equal(results(appState(snapshot(), { query: "zzz" })).empty, "No books match “zzz”."); // Phase 4 wording
        assert.equal(results(appState(snapshot({ library: { books: [] } }))).empty, "Your library is empty.");
        assert.equal(results(appState(snapshot({ library: { books: [] } }), { query: "x" })).empty, "Your library is empty."); // Phase 4
        assert.deepEqual(results(appState(snapshot({ status: "loading" }))), { empty: null, emptyActions: [], cards: [] });
    });

    test("actions are disabled unless the library is ready and no save is running", () => {
        assert.equal(results(appState()).cards[0].disabled, false);
        for (const status of ["read-only", "recovery", "unavailable", "busy", "newer-version", "loading"]) {
            assert.equal(canEdit(appState(snapshot({ status }))), false, status);
        }
        assert.equal(results(appState(snapshot(), { saving: true })).cards[0].disabled, true);
        assert.equal(canEdit(appState(snapshot({ mode: "memory" }))), true, "a memory session can be edited");
    });

    test("journaled books are marked pending (not in a memory session)", () => {
        const snap = snapshot({ status: "read-only", unfinishedSave: { pending: ["b-3"] } });
        assert.deepEqual(results(appState(snap)).cards.map((c) => c.pending), [false, false, true]);
        const memory = snapshot({ mode: "memory", unfinishedSave: { pending: ["b-3"] } });
        assert.deepEqual(results(appState(memory)).cards.map((c) => c.pending), [false, false, false]);
    });
});

describe("form", () => {
    test("add and edit modes", () => {
        assert.deepEqual(form(appState()), { mode: "add", heading: "Add a Book", submitLabel: "Add Book", showCancel: false, disabled: false, errors: {}, maxDate: "2026-12-20" });
        const editing = form(appState(snapshot(), { editing: { id: "b-1", updatedAt: BOOK.updatedAt }, formErrors: { rating: "x" } }));
        assert.deepEqual([editing.mode, editing.heading, editing.submitLabel, editing.showCancel, editing.errors], ["edit", "Edit a Book", "Save Changes", true, { rating: "x" }]);
    });

    test("disabled whenever the library can't be changed", () => {
        assert.equal(form(appState(snapshot({ status: "read-only" }))).disabled, true);
        assert.equal(form(appState(snapshot(), { saving: true })).disabled, true);
    });
});

describe("status banner", () => {
    test("none when ready", () => {
        assert.equal(statusBanner(snapshot()), null);
    });

    test("loading", () => {
        assert.equal(statusBanner(snapshot({ status: "loading" })).title, "Opening your library…");
    });

    test("memory-only session: labeled, offers a backup", () => {
        const banner = statusBanner(snapshot({ mode: "memory" }));
        assert.equal(banner.title, "Changes aren't being saved");
        assert.deepEqual(actionsOf(banner), [ACTIONS.DOWNLOAD_BACKUP]);
    });

    test("busy (load-interrupted): Try again", () => {
        const banner = statusBanner(snapshot({ status: "busy", library: { books: [] }, notices: [{ code: "load-interrupted" }] }));
        assert.deepEqual(actionsOf(banner), [ACTIONS.RETRY]);
    });

    test("newer version: reload the page (new code), nothing changed", () => {
        const banner = statusBanner(snapshot({ status: "newer-version", library: { books: [] } }));
        assert.match(banner.body.join(" "), /Nothing has been changed/);
        assert.deepEqual(actionsOf(banner), [ACTIONS.RELOAD_PAGE]);
    });

    test("unavailable: memory session only when the store allows it", () => {
        const blocked = statusBanner(snapshot({ status: "unavailable", memorySessionAvailable: true, notices: [{ code: "storage-write-blocked" }] }));
        assert.deepEqual(actionsOf(blocked), [ACTIONS.MEMORY_SESSION, ACTIONS.RETRY, ACTIONS.DOWNLOAD_BACKUP]);
        assert.match(blocked.title, /isn't allowing/);
        const noStorage = statusBanner(snapshot({ status: "unavailable", memorySessionAvailable: false, library: { books: [] } }));
        assert.deepEqual(actionsOf(noStorage), [ACTIONS.RETRY]);
        assert.match(noStorage.title, /can't be opened/);
    });

    test("recovery (damaged library): download first, restore, or start fresh", () => {
        const copied = statusBanner(snapshot({ status: "recovery", library: { books: [] }, recovery: { source: "books", quarantineKey: "k" } }));
        assert.deepEqual(actionsOf(copied), [ACTIONS.DOWNLOAD_RECOVERY, ACTIONS.RESTORE_LEGACY, ACTIONS.START_FRESH]);
        assert.match(copied.body[0], /a copy of the damaged data was kept/);
        const notCopied = statusBanner(snapshot({ status: "recovery", recovery: { source: "books", quarantineKey: null } }));
        assert.match(notCopied.body[0], /safety copy couldn't be made/);
    });

    test("recovery (unreadable v1 data): download, try again, or start fresh (never restore from it)", () => {
        const banner = statusBanner(snapshot({ status: "recovery", recovery: { source: "legacy", quarantineKey: null } }));
        assert.deepEqual(actionsOf(banner), [ACTIONS.DOWNLOAD_RECOVERY, ACTIONS.RETRY, ACTIONS.START_FRESH]);
    });

    describe("read-only, by cause", () => {
        const readOnly = (notices, extra = {}) => statusBanner(snapshot({ status: "read-only", notices, ...extra }));

        test("reload-required (each reason): Reload my library", () => {
            for (const reason of ["incomplete-save", "unresolved-save", "changed-during-save"]) {
                const banner = readOnly([{ code: "reload-required", reason }]);
                assert.deepEqual(actionsOf(banner), [ACTIONS.RETRY], reason);
                assert.equal(banner.actions[0].label, "Reload my library");
            }
            assert.match(readOnly([{ code: "reload-required", reason: "incomplete-save" }]).body[0], /Nothing will be lost/);
        });

        test("unfinished save: counts pending books; retry, backup, recovery data, set aside", () => {
            const banner = readOnly([{ code: "incomplete-save", resolved: false, pending: ["b-3"], error: "quota" }], { unfinishedSave: { pending: ["b-3"] } });
            assert.deepEqual(actionsOf(banner), [ACTIONS.RETRY, ACTIONS.DOWNLOAD_BACKUP, ACTIONS.DOWNLOAD_RECOVERY, ACTIONS.DISCARD_UNFINISHED]);
            const text = banner.body.join(" ");
            assert.match(text, /1 book is marked “Not saved yet”/);
            assert.match(text, /storage is full/);
            const two = readOnly([{ code: "incomplete-save", resolved: false, error: "unrestorable" }], { unfinishedSave: { pending: ["a", "b"] } });
            assert.match(two.body.join(" "), /2 books are marked/);
            assert.match(two.body.join(" "), /damaged and can't be restored automatically/);
        });

        test("a pending reload outranks the unfinished-save summary", () => {
            const banner = readOnly([{ code: "reload-required", reason: "incomplete-save" }], { unfinishedSave: { pending: ["x"] } });
            assert.equal(banner.title, "Your library needs to be reloaded");
        });

        test("repair-not-saved / repair-pending", () => {
            for (const code of ["repair-not-saved", "repair-pending"]) {
                assert.deepEqual(actionsOf(readOnly([{ code }])), [ACTIONS.RETRY, ACTIONS.DOWNLOAD_BACKUP], code);
            }
        });

        test("legacy-backup-failed, hearts-damaged-not-preserved, save-failed, lock-unavailable", () => {
            assert.deepEqual(actionsOf(readOnly([{ code: "legacy-backup-failed" }])), [ACTIONS.RETRY, ACTIONS.DOWNLOAD_RECOVERY]);
            assert.deepEqual(actionsOf(readOnly([{ code: "hearts-damaged-not-preserved" }])), [ACTIONS.RETRY, ACTIONS.DOWNLOAD_RECOVERY]);
            assert.deepEqual(actionsOf(readOnly([{ code: "save-failed" }], { library: { books: [] } })), [ACTIONS.RETRY]);
            assert.deepEqual(actionsOf(readOnly([{ code: "save-failed" }], { recovery: { source: "legacy" } })), [ACTIONS.RETRY, ACTIONS.DOWNLOAD_BACKUP, ACTIONS.DOWNLOAD_RECOVERY]);
            assert.deepEqual(actionsOf(readOnly([{ code: "lock-unavailable" }])), [ACTIONS.RETRY]);
            assert.deepEqual(actionsOf(readOnly([])), [ACTIONS.RETRY]);
        });

        test("I1: full storage adds the note and the memory session (only when the store allows it)", () => {
            const banner = readOnly([{ code: "save-failed", error: "quota" }, { code: "storage-full" }], { memorySessionAvailable: true });
            assert.match(banner.body.join(" "), /storage is full/);
            assert.equal(actionsOf(banner).at(-1), ACTIONS.MEMORY_SESSION);
            assert.equal(actionsOf(readOnly([{ code: "save-failed" }])).includes(ACTIONS.MEMORY_SESSION), false);
        });
    });

    test("a refused recovery step shows its flow; continuing needs the download first", () => {
        const flow = { op: "start-fresh", reason: "damaged-copy-not-saved", downloaded: false };
        const banner = statusBanner(snapshot({ status: "recovery", recovery: { source: "books" } }), { flow });
        assert.deepEqual(banner.actions, [], "only the step's own buttons");
        assert.deepEqual(banner.flow.actions.map((a) => [a.action, a.disabled === true]), [
            [ACTIONS.FLOW_DOWNLOAD, false], [ACTIONS.FLOW_CONTINUE, true], [ACTIONS.FLOW_CANCEL, false]
        ]);
        assert.equal(recoveryFlow({ ...flow, downloaded: true }).actions[1].disabled, false);
        assert.match(recoveryFlow({ ...flow, reason: "journal-copy-not-saved" }).actions[0].label, /unfinished save/);
    });
});

test("buildViewModel never mutates the app state", () => {
    const state = appState(snapshot({ status: "read-only", notices: [{ code: "save-failed" }] }), { messages: [{ id: 1, tone: "info", text: "x" }] });
    const vm = buildViewModel(state); // frozen input: any mutation would throw
    assert.equal(vm.status, "read-only");
    assert.notEqual(vm.messages[0], state.messages[0]);
});
