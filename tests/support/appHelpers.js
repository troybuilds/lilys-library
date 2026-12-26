// Helpers for app (Phase 3) tests. Not a test file.
import assert from "node:assert/strict";
import { KEYS } from "../../js/storageKeys.js";
import { addBook } from "../../js/library.js";
import { startApp } from "../../js/app.js";
import { MemoryStorage, FakeLockManager, quotaError, tickingClock, instantSleep } from "./memoryStorage.js";
import { makeStore, counterIds, READ_BOOK } from "./storeHelpers.js";
import { fakeWindow, settle, fireEvent } from "./fakeDom.js";
import { deepFreeze } from "../helpers.js";

export { settle };

/** Storage holding a ready v2 library (optionally with books added through a store). */
export async function readyStorage({ books = [], data = {} } = {}) {
    const storage = new MemoryStorage({ data });
    const store = makeStore(storage, { idPrefix: "seed" });
    await store.load();
    for (const book of books) assert.equal((await store.commit(addBook(book))).ok, true);
    storage.clearLog();
    return { storage, store };
}

/** Makes the next commit's books write AND its Heart Jar rollback fail (an unfinished save). */
export async function commitIncomplete(storage, store, operation) {
    let heartsWrites = 0;
    storage.onSet = ({ key }) => {
        if (key === KEYS.BOOKS) return quotaError();
        if (key === KEYS.HEARTS && ++heartsWrites > 1) return quotaError();
        return undefined;
    };
    const result = await store.commit(operation);
    storage.onSet = undefined;
    assert.equal(result.incomplete, true, "precondition: the save is incomplete");
    return result;
}

/**
 * Storage with an unfinished save: "Already here" is stored; READ_BOOK
 * ("Piranesi", one heart) exists only in the Heart Jar's journal.
 */
export async function unfinishedSaveStorage() {
    const { storage, store } = await readyStorage({ books: [{ title: "Already here", author: "A", status: "unread" }] });
    const result = await commitIncomplete(storage, store, addBook(READ_BOOK));
    storage.clearLog();
    return { storage, pendingId: result.awarded[0] };
}

/** Storage whose Heart Jar journal holds a book that cannot be restored (tampered). */
export async function brokenJournalStorage() {
    const { storage } = await readyStorage({ books: [{ title: "Already here", author: "A", status: "unread" }] });
    const hearts = JSON.parse(storage.getItem(KEYS.HEARTS));
    hearts.tx = { id: "tx-broken", awarded: [], at: "2026-12-20T18:00:00.000Z", books: [{ book: { id: "bad id", title: "?" }, created: true }] };
    storage.map.set(KEYS.HEARTS, JSON.stringify(hearts));
    storage.clearLog();
    return { storage };
}

/**
 * Starts the real app (app.js) on the real index.html in a fake window.
 * @param {object} [options]
 * @param {MemoryStorage} [options.storage]
 * @param {FakeLockManager|null} [options.locks]  null selects the lease fallback
 * @param {(text: string) => boolean} [options.confirm]
 * @param {boolean} [options.freeze]  deep-freeze every store snapshot the app sees
 */
export async function startOn({
    storage = new MemoryStorage(),
    locks = new FakeLockManager(),
    confirm = () => true,
    tabId = "tab-app",
    freeze = true,
    storageThrows = null,
    storeOptions = {},
    retryDelays = [0, 0]
} = {}) {
    const win = fakeWindow({ storage, locks, confirm, storageThrows });
    const app = startApp(win, {
        store: {
            now: tickingClock(),
            generateId: counterIds(tabId),
            tabId,
            sleep: instantSleep,
            lease: { ttlMs: 50, settleMs: 0, retryDelayMs: 1, retries: 3 },
            ...storeOptions
        },
        controller: { retryDelays }
    });
    if (freeze) freezeSnapshots(app.store);
    await app.ready;
    await settle();
    return { win, app, doc: win.document, storage, ...domHelpers(win.document) };
}

/**
 * Deep-freezes every snapshot (and the data it shares) the store hands out,
 * so any attempt by the app to mutate store data throws (ES modules are
 * strict mode).
 */
export function freezeSnapshots(store) {
    for (const name of ["load", "refresh", "commit", "startFresh", "restoreFromLegacy", "discardUnfinishedSave"]) {
        const original = store[name];
        store[name] = async (...args) => {
            const result = await original(...args);
            deepFreeze(store.getState());
            if (result && result.state) deepFreeze(result.state);
            if (result && result.status) deepFreeze(result);
            return result;
        };
    }
    const getState = store.getState;
    store.getState = () => deepFreeze(getState());
    const startMemorySession = store.startMemorySession;
    store.startMemorySession = () => {
        const result = startMemorySession();
        if (result.state) deepFreeze(result.state);
        return result;
    };
    return store;
}

const squash = (text) => text.replace(/\s+/g, " ").trim();

export function domHelpers(doc) {
    const $ = (id) => doc.getElementById(id);
    const cards = () => $("results").query({ tag: "article" });
    const helpers = {
        $,
        cards,
        cardIds: () => cards().map((c) => c.getAttribute("data-book-id")),
        cardTitles: () => cards().map((c) => c.query({ tag: "h3" })[0].textContent),
        card: (id) => cards().find((c) => c.getAttribute("data-book-id") === id) ?? null,
        cardDetails(id) {
            const card = helpers.card(id);
            return Object.fromEntries(card.query({ tag: "p" })
                .filter((p) => p.query({ tag: "strong" }).length === 1)
                .map((p) => {
                    const label = p.query({ tag: "strong" })[0].textContent.replace(/:$/, "");
                    return [label, p.textContent.slice(p.query({ tag: "strong" })[0].textContent.length).trim()];
                }));
        },
        /** Clicks a card's button by the book's ID. */
        async clickCard(id, action) {
            const button = helpers.card(id).query({ attr: ["data-action", action] })[0];
            button.click();
            await settle();
        },
        bannerVisible: () => !$("statusBanner").hidden,
        bannerTitle: () => squash($("statusBanner").query({ tag: "h2" })[0]?.textContent ?? ""),
        bannerText: () => squash($("statusBanner").textContent),
        bannerTone: () => ($("statusBanner").getAttribute("class") ?? "").replace("status-banner", "").trim(),
        bannerButtons: () => $("statusBanner").query({ tag: "button" }).map((b) => b.textContent),
        bannerButton: (label) => $("statusBanner").query({ tag: "button" }).find((b) => b.textContent === label) ?? null,
        async clickBanner(label) {
            const button = helpers.bannerButton(label);
            assert.ok(button, `banner button "${label}" exists (have: ${helpers.bannerButtons().join(" | ")})`);
            button.click();
            await settle();
        },
        messageTexts: () => $("messages").query({ attr: ["class"] }).filter((n) => n.getAttribute("class") === "message-text").map((n) => squash(n.textContent)),
        resultsText: () => squash($("results").textContent),
        announced: () => $("announcer").textContent,
        fill(values) {
            const ids = { title: "newTitleInput", author: "newAuthorInput", series: "newSeriesInput", genre: "newGenreInput", status: "newReadInput", rating: "newRatingInput", lastRead: "newLastReadInput" };
            for (const [field, value] of Object.entries(values)) $(ids[field]).value = value;
        },
        formValues() {
            return {
                title: $("newTitleInput").value, author: $("newAuthorInput").value, series: $("newSeriesInput").value,
                genre: $("newGenreInput").value, status: $("newReadInput").value, rating: $("newRatingInput").value,
                lastRead: $("newLastReadInput").value
            };
        },
        async submit() {
            $("addBookButton").click();
            await settle();
        },
        async addViaForm(values) {
            helpers.fill(values);
            await helpers.submit();
        },
        async searchFor(text) {
            $("authorInput").value = text;
            $("searchButton").click();
            await settle();
        },
        /** Types into the search box: the list follows each input event. */
        async typeSearch(text) {
            $("authorInput").value = text;
            fireEvent($("authorInput"), "input");
            await settle();
        },
        async pressKeyInSearch(key) {
            const allowed = fireEvent($("authorInput"), "keydown", { key });
            await settle();
            return allowed;
        },
        async clickFilter(value) {
            const button = $("statusFilter").query({ attr: ["data-filter", value] })[0];
            button.click();
            await settle();
        },
        pressedFilters: () => $("statusFilter").query({ attr: ["data-filter"] })
            .filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.getAttribute("data-filter")),
        countText: () => ($("resultCount").hidden ? "" : $("resultCount").textContent),
        noteText: () => squash($("searchNote").query({ tag: "p" })[0]?.textContent ?? ""),
        emptyText: () => $("results").query({ attr: ["class", "empty-results"] })[0]?.textContent ?? "",
        regionButtons: (id) => $(id).query({ tag: "button" }).map((b) => b.textContent),
        async clickRegionButton(id, label) {
            const button = $(id).query({ tag: "button" }).find((b) => b.textContent === label);
            assert.ok(button, `"${label}" in #${id} (have: ${helpers.regionButtons(id).join(" | ")})`);
            button.click();
            await settle();
        },
        fieldError: (field) => {
            const ids = { title: "newTitleError", author: "newAuthorError", rating: "newRatingError", lastRead: "newLastReadError", status: "newReadError", series: "newSeriesError", genre: "newGenreError" };
            const el = $(ids[field]);
            return el.hidden ? "" : el.textContent;
        }
    };
    return helpers;
}

export function storedBooks(storage) {
    return JSON.parse(storage.getItem(KEYS.BOOKS)).books;
}

export { MemoryStorage, FakeLockManager, quotaError, makeStore, READ_BOOK };
