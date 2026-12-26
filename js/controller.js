// The application controller: owns the app state, runs every store call and
// asks the view to render. It never touches the DOM directly (render.js
// does) and never touches storage directly (store.js does).
//
// App state is replaced, never mutated: each change builds a new object
// with spread copies, and store data (snapshots, books) is only read.
//
// Dependencies are injected so the controller runs in tests:
//   store  from store.js (createStore)
//   view   { render(vm), readForm(), fillForm(values), resetForm(),
//            readSearch(), setSearch(text), focusField(field), announce(text),
//            focusSearch?(), focusFilter?(value), openFilePicker?(),
//            focusImportPanel?(), focusImportButton?() }
//   ui     { confirm(text) -> boolean, download(file), reloadPage(),
//            wait(ms) -> Promise }

import { addBook, editBook, setFavorite, deleteBook } from "./library.js";
import { displayTitle } from "./book.js";
import { findBooks, normalizeFilter } from "./search.js";
import { todayDateOnly } from "./dates.js";
import { KEYS } from "./storageKeys.js";
import { buildViewModel, canEdit, canExport, canImport, ACTIONS } from "./view.js";
import { noticeMessage, isBannerNotice, commitErrorMessage, refusalMessage, restoreErrorMessage } from "./text.js";
import { parseBackup, MAX_BACKUP_BYTES } from "./restore.js";

/** Automatic retries of a load that found the library busy in another tab. */
export const DEFAULT_RETRY_DELAYS = Object.freeze([400, 1200]);

/** Store refusals after which the latest stored state should be shown. */
const REFRESH_AFTER_REFUSAL = new Set(["state-changed", "newer-version", "library-is-healthy", "not-in-recovery", "no-unfinished-save"]);

/** Conflicts that leave saving enabled but mean the shown data is out of date. */
const STALE_CONFLICTS = new Set(["lock-lost", "changed-during-save", "overlap-detected"]);

const COPY_REFUSALS = new Set(["damaged-copy-not-saved", "journal-copy-not-saved"]);

export const CONFIRM = Object.freeze({
    memorySession:
        "Continue without saving?\n\nThis browser isn't saving your library. Any changes you make now are kept only until this page is closed. Download a backup before closing it to keep them.",
    startFresh:
        "Start with an empty library?\n\nThe library that couldn't be read is not deleted: a copy stays in this browser (or in the file you downloaded).",
    restoreLegacy:
        "Rebuild your library from the earlier version's data?\n\nThe library that couldn't be read is not deleted: a copy stays in this browser (or in the file you downloaded).",
    discardUnfinished:
        "Set the unfinished save aside?\n\nBooks marked “Not saved yet” will be removed from your library. A copy of the unfinished save is kept in this browser, and the backup you downloaded has them too. Hearts already earned stay in your Heart Jar.",
    continueWithoutCopy:
        "Continue without a safety copy in this browser?\n\nOnly the file you just downloaded will have a copy of this data. Keep it somewhere safe."
});

/** The second confirmation before an import replaces the library. */
export function replaceConfirmText(currentCount, backupCount, fileName) {
    const books = (n) => `${n} ${n === 1 ? "book" : "books"}`;
    return `Replace your library now?\n\nYour current ${books(currentCount)} will be replaced by the ${books(backupCount)} in “${fileName}”. A safety copy of your current library is saved in this browser first.`;
}

export function deleteConfirmText(book) {
    return `Are you sure you want to delete "${displayTitle(book)}"?`;
}

/** A book's values as the form shows them (all strings). */
export function bookToForm(book) {
    return {
        title: book.title,
        author: book.author,
        series: book.series,
        genre: book.genre,
        status: book.status,
        rating: book.rating === null ? "" : String(book.rating),
        lastRead: book.lastRead
    };
}

/** Form values as an add/edit input: exactly the editable form fields. */
export function formToInput(values) {
    return {
        title: values.title ?? "",
        author: values.author ?? "",
        series: values.series ?? "",
        genre: values.genre ?? "",
        status: values.status ?? "",
        rating: values.rating ?? "",
        lastRead: values.lastRead ?? ""
    };
}

const FIELD_ORDER = Object.freeze(["title", "author", "series", "genre", "status", "rating", "lastRead"]);

/**
 * @param {object} options
 * @param {object} options.store
 * @param {object} options.view
 * @param {object} options.ui
 * @param {() => Date} [options.now]
 * @param {number[]} [options.retryDelays]
 */
export function createController({ store, view, ui, now = () => new Date(), retryDelays = DEFAULT_RETRY_DELAYS }) {
    let state = {
        snapshot: store.getState(),
        query: "",
        filter: "all",
        lastSaved: null,
        importPreview: null,
        importError: null,
        backupNote: null,
        editing: null,
        formErrors: {},
        conflict: null,
        messages: [],
        saving: false,
        flow: null,
        backupDownloaded: false,
        celebration: null,
        today: todayDateOnly(now())
    };
    let seenNotices = 0;
    // Each save that earns hearts gets a new token, so the Heart Jar
    // celebrates it once and never replays it on later renders.
    let nextCelebration = 1;
    let nextMessageId = 1;
    // Texts Lily dismissed: not shown again in this page session, even when
    // a reload reports the same notice again.
    const dismissed = new Set();
    let working = false;
    let refreshPending = false;

    // ---- State and rendering ---------------------------------------------------

    function render() {
        state = { ...state, today: todayDateOnly(now()) };
        view.render(buildViewModel(state));
    }

    function set(patch) {
        state = { ...state, ...patch };
        render();
    }

    function withMessage(messages, message) {
        if (!message) return messages;
        if (dismissed.has(message.text)) return messages;
        if (messages.some((m) => m.text === message.text)) return messages; // shown already
        return [...messages, { ...message, id: nextMessageId++ }];
    }

    function addMessage(message) {
        state = { ...state, messages: withMessage(state.messages, message) };
    }

    function findBook(id) {
        return state.snapshot.library?.books?.find((b) => b.id === id) ?? null;
    }

    /**
     * Takes a store snapshot into the app state. New notices become
     * messages (the banner covers lasting states). `fresh`: the snapshot
     * comes from a new load, whose notice list starts over.
     */
    function absorb(snapshot, { fresh = false } = {}) {
        const notices = snapshot.notices ?? [];
        if (fresh || notices.length < seenNotices) seenNotices = 0;
        let messages = state.messages;
        for (const notice of notices.slice(seenNotices)) {
            if (!isBannerNotice(notice)) messages = withMessage(messages, noticeMessage(notice));
        }
        seenNotices = notices.length;
        const patch = { snapshot, messages };
        if (fresh) {
            // A new load: any recovery step in progress, and any backup taken
            // of the previous view, no longer apply.
            patch.flow = null;
            patch.backupDownloaded = false;
        }
        state = { ...state, ...patch };
    }

    /** Runs one async action at a time; others are ignored while it runs. */
    async function exclusive(task) {
        if (working) return undefined;
        working = true;
        try {
            return await task();
        } finally {
            working = false;
            if (refreshPending) {
                refreshPending = false;
                queueMicrotask(() => externalChange());
            }
        }
    }

    // ---- Loading ---------------------------------------------------------------

    async function loadLibrary() {
        let snapshot = await store.load();
        absorb(snapshot, { fresh: true });
        for (const delay of retryDelays) {
            if (snapshot.status !== "busy") break;
            render();
            await ui.wait(delay);
            snapshot = await store.load();
            absorb(snapshot, { fresh: true });
        }
        render();
        return snapshot;
    }

    async function refresh() {
        absorb(await store.refresh(), { fresh: true });
    }

    function start() {
        render();
        return exclusive(loadLibrary);
    }

    /** Another tab changed the library: show the latest stored version. */
    function externalChange() {
        if (store.getState().mode === "memory") return Promise.resolve();
        if (working) {
            refreshPending = true;
            return Promise.resolve();
        }
        return exclusive(async () => {
            await refresh();
            render();
        });
    }

    // ---- Saving ------------------------------------------------------------------

    /** Applies a library.js operation through the store and reports the outcome. */
    async function runCommit(operation, save = () => store.commit(operation)) {
        set({ saving: true });
        let result;
        try {
            result = await save();
        } catch {
            result = { ok: false, error: "failed" };
        }
        const snapshot = store.getState();
        absorb(snapshot);
        for (const notice of result.notices ?? []) addMessage(noticeMessage(notice));
        if (!result.ok && result.error !== "invalid" && !result.restore) addMessage(commitErrorMessage(result, snapshot.status));
        state = { ...state, saving: false };
        // Celebrate only hearts the store reports this save earned (never on
        // load, reload, import or another tab's change; never for a save that
        // did not finish).
        const earned = result.ok === true && Array.isArray(result.awarded) ? result.awarded.length : 0;
        if (earned > 0) state = { ...state, celebration: { token: nextCelebration++, earned } };

        // The shown data may be out of date: show the latest stored version.
        // (After an unfinished save the store requires a reload instead,
        // which the banner offers.)
        // A save refused because the stored data is now unreadable to this
        // version (newer or damaged, written by another tab) also needs a
        // reload, which then shows the right banner.
        const stale = result.error === "conflict" && STALE_CONFLICTS.has(result.conflict?.code) && snapshot.status === "ready";
        const unreadable = result.error === "reload-required" && snapshot.status === "ready";
        // (An import refused as "library-changed" needs no reload: the store
        // already shows the latest library it read.)
        if (stale || unreadable || (result.error === "unavailable" && snapshot.status === "unavailable")) await refresh();
        return result;
    }

    function submitForm(values) {
        return exclusive(async () => {
            if (!canEdit(state)) return undefined;
            const input = formToInput(values);
            const editing = state.editing;
            const operation = editing ? editBook(editing.id, input, editing.updatedAt) : addBook(input);
            const result = await runCommit(operation);
            if (result.ok) {
                const book = findBook(editing ? editing.id : result.bookId);
                // The search and status filter stay as they were.
                view.resetForm();
                const savedId = editing ? editing.id : result.bookId;
                state = { ...state, editing: null, formErrors: {}, conflict: null, lastSaved: savedId ? { id: savedId } : null };
                render();
                if (book) {
                    const done = editing ? `Saved changes to “${displayTitle(book)}”.` : `Added “${displayTitle(book)}”.`;
                    view.announce(isShown(book.id) ? done : `${done} The current search or filter hides it.`);
                }
                return result;
            }
            if (result.error === "invalid") {
                set({ formErrors: { ...result.errors } });
                const first = FIELD_ORDER.find((field) => result.errors[field]);
                if (first) view.focusField(first);
                return result;
            }
            const code = result.conflict?.code;
            if (code === "changed-elsewhere") {
                state = { ...state, conflict: { id: editing.id, current: result.conflict.current }, formErrors: {} };
            } else if (code === "deleted-elsewhere") {
                // The typed values stay in the form, which becomes an Add form.
                state = { ...state, editing: null, conflict: null, formErrors: {} };
            }
            render();
            return result;
        });
    }

    function startEdit(id) {
        if (!canEdit(state) || working) return;
        const book = findBook(id);
        if (!book) {
            addMessage({ tone: "info", text: "That book isn't in your library anymore." });
            render();
            return;
        }
        view.fillForm(bookToForm(book));
        set({ editing: { id: book.id, updatedAt: book.updatedAt }, formErrors: {}, conflict: null });
        view.focusField("title");
    }

    function cancelEdit() {
        if (working) return;
        view.resetForm();
        set({ editing: null, formErrors: {}, conflict: null });
    }

    /** After a "changed in another tab" conflict: load the latest version into the form. */
    function useLatest(messageId) {
        const conflict = state.conflict;
        const messages = state.messages.filter((m) => String(m.id) !== String(messageId));
        if (!conflict) {
            set({ messages });
            return;
        }
        const current = findBook(conflict.id) ?? conflict.current;
        view.fillForm(bookToForm(current));
        set({ editing: { id: current.id, updatedAt: current.updatedAt }, conflict: null, formErrors: {}, messages });
        view.focusField("title");
    }

    function removeBook(id) {
        return exclusive(async () => {
            if (!canEdit(state)) return undefined;
            const book = findBook(id);
            if (!book) return undefined;
            if (!ui.confirm(deleteConfirmText(book))) return undefined;
            const result = await runCommit(deleteBook(id));
            if (result.ok) {
                if (state.editing?.id === id) {
                    view.resetForm();
                    state = { ...state, editing: null, formErrors: {}, conflict: null };
                }
                if (!result.changed) addMessage({ tone: "info", text: "That book had already been deleted in another tab." });
            }
            render();
            if (result.ok && result.changed) view.announce(`Deleted “${displayTitle(book)}”.`);
            return result;
        });
    }

    function toggleFavorite(id) {
        return exclusive(async () => {
            if (!canEdit(state)) return undefined;
            const book = findBook(id);
            if (!book) return undefined;
            const value = !book.favorite;
            const result = await runCommit(setFavorite(id, value));
            render();
            if (result.ok && result.changed) {
                view.announce(value ? `Added “${displayTitle(book)}” to favorites.` : `Removed “${displayTitle(book)}” from favorites.`);
            }
            return result;
        });
    }

    function isShown(id) {
        return findBooks(state.snapshot.library?.books ?? [], { query: state.query, filter: state.filter }).some((b) => b.id === id);
    }

    /** Applies the search text (the status filter is kept). */
    function search(query) {
        const text = typeof query === "string" ? query : "";
        if (text === state.query) return;
        set({ query: text, lastSaved: null });
    }

    /** Empties the search box (the status filter is kept). */
    function clearSearch() {
        view.setSearch("");
        set({ query: "", lastSaved: null });
        view.focusSearch?.();
    }

    /** Shows all, read or unread books (the search text is kept). */
    function setFilter(filter) {
        const value = normalizeFilter(filter);
        if (value === state.filter) return;
        set({ filter: value, lastSaved: null });
    }

    /** Back to the whole library: no search, All books, cursor in the search box. */
    function resetSearch() {
        view.setSearch("");
        set({ query: "", filter: "all", lastSaved: null });
        view.focusSearch?.();
    }

    function clearFilter() {
        set({ filter: "all", lastSaved: null });
        view.focusFilter?.("all");
    }

    // ---- Recovery ------------------------------------------------------------------

    const RECOVERY_OPS = {
        "start-fresh": (options) => store.startFresh(options),
        "restore-legacy": (options) => store.restoreFromLegacy(options),
        "discard-unfinished": (options) => store.discardUnfinishedSave(options)
    };

    function recoveryOp(op, { overwriteWithoutCopy = false } = {}) {
        return exclusive(async () => {
            let result;
            try {
                result = await RECOVERY_OPS[op]({ confirmed: true, overwriteWithoutCopy });
            } catch {
                result = { ok: false, error: "failed" };
            }
            if (result.state) {
                absorb(result.state, { fresh: true });
                if (result.ok && op === "start-fresh") addMessage({ tone: "success", text: "Your library is starting fresh." });
            } else if (COPY_REFUSALS.has(result.error)) {
                addMessage(refusalMessage(result));
                state = { ...state, flow: { op, reason: result.error, downloaded: false } };
            } else {
                addMessage(refusalMessage(result));
                if (REFRESH_AFTER_REFUSAL.has(result.error)) await refresh();
            }
            render();
            return result;
        });
    }

    function startMemorySession() {
        if (working || !state.snapshot.memorySessionAvailable) return;
        if (!ui.confirm(CONFIRM.memorySession)) return;
        const result = store.startMemorySession();
        if (result.ok) absorb(result.state);
        else addMessage(refusalMessage(result));
        render();
    }

    function download(file, { backup = false } = {}) {
        if (!file) {
            addMessage({ tone: "info", text: "There's nothing to download right now." });
            render();
            return false;
        }
        try {
            ui.download(file);
        } catch {
            addMessage({ tone: "error", text: `${file.filename} couldn't be downloaded. Nothing was changed. Please try again.` });
            render();
            return false;
        }
        if (backup) state = { ...state, backupDownloaded: true };
        render();
        // The browser can't tell whether the download finished (Lily may
        // cancel its save dialog), so this never claims it did.
        view.announce(`Your file ${file.filename} is ready. Check your downloads.`);
        return true;
    }

    function flowDownload() {
        const flow = state.flow;
        if (!flow) return;
        const file = flow.reason === "journal-copy-not-saved"
            ? store.rawDownload(KEYS.HEARTS)
            : store.recoveryDownload() ?? store.rawDownload(KEYS.BOOKS);
        if (download(file)) set({ flow: { ...flow, downloaded: true } });
    }

    function flowContinue() {
        const flow = state.flow;
        if (!flow || flow.downloaded !== true || working) return undefined;
        if (!ui.confirm(CONFIRM.continueWithoutCopy)) return undefined;
        return recoveryOp(flow.op, { overwriteWithoutCopy: true });
    }

    function discardUnfinished() {
        if (working || !state.snapshot.unfinishedSave) return undefined;
        if (!state.backupDownloaded) {
            addMessage({
                tone: "warning",
                text: "Please download a backup first, so the books that aren't saved yet are kept.",
                actions: [{ action: ACTIONS.DOWNLOAD_BACKUP, label: "Download a backup" }]
            });
            render();
            return undefined;
        }
        if (!ui.confirm(CONFIRM.discardUnfinished)) return undefined;
        return recoveryOp("discard-unfinished");
    }

    // ---- Export and import (a full restore) ------------------------------------------

    /** Downloads the whole library as a backup file. Changes nothing. */
    function exportLibrary() {
        if (!canExport(state)) return false;
        let file;
        try {
            file = store.exportFile();
        } catch {
            file = undefined;
        }
        if (!file) {
            set({ backupNote: { tone: "error", text: "The backup couldn't be prepared. Nothing was changed. Please try again." } });
            return false;
        }
        try {
            ui.download(file);
        } catch {
            set({ backupNote: { tone: "error", text: `${file.filename} couldn't be downloaded. Nothing was changed. Please try again.` } });
            return false;
        }
        // The browser can't confirm the download finished, so this never claims it did.
        set({ backupDownloaded: true, backupNote: { tone: "success", text: `Your backup file is ready (${file.filename}). Check your downloads and keep it somewhere safe.` } });
        view.announce(`Your backup file ${file.filename} is ready. Check your downloads.`);
        return true;
    }

    function chooseImport() {
        if (!canImport(state)) return;
        view.openFilePicker?.();
    }

    /**
     * Reads and checks a chosen backup file, then shows what it holds.
     * Nothing is changed until Lily confirms (twice).
     * @param {{ name: string, size: number, text: () => Promise<string> } | null} file
     */
    function chooseImportFile(file) {
        return exclusive(async () => {
            if (!file || !canImport(state)) return undefined;
            const fileName = typeof file.name === "string" && file.name !== "" ? file.name : "the chosen file";
            const refuse = (error, problems = []) => {
                set({ importPreview: null, importError: { fileName, error, problems }, backupNote: null });
                view.announce(`That file can't be imported.`);
                return { ok: false, error };
            };
            if (typeof file.size === "number" && file.size > MAX_BACKUP_BYTES) return refuse("too-large");
            let text;
            try {
                text = await file.text();
            } catch {
                return refuse("unreadable");
            }
            const parsed = parseBackup(text, { now: now() });
            if (!parsed.ok) return refuse(parsed.error, parsed.problems);
            set({
                importError: null,
                backupNote: null,
                importPreview: { fileName, text, summary: parsed.summary, revision: state.snapshot.revision, changedElsewhere: false }
            });
            view.focusImportPanel?.();
            return { ok: true };
        });
    }

    function cancelImport() {
        if (working) return;
        set({ importPreview: null, importError: null });
        view.focusImportButton?.();
    }

    /** After the preview: confirm once more, then replace the library through the store. */
    function confirmImport() {
        return exclusive(async () => {
            const preview = state.importPreview;
            if (!preview || !canImport(state)) return undefined;
            const current = state.snapshot.library?.books?.length ?? 0;
            if (!ui.confirm(replaceConfirmText(current, preview.summary.books, preview.fileName))) return undefined;
            const result = await runCommit(null, async () => ({
                ...(await store.restoreBackup(preview.text, { confirmed: true, expectedRevision: preview.revision })),
                restore: true
            }));
            if (result.ok) {
                if (state.editing) view.resetForm();
                state = { ...state, importPreview: null, importError: null, editing: null, formErrors: {}, conflict: null, lastSaved: null };
                addMessage({
                    tone: "success",
                    text: `Your library was restored from “${preview.fileName}”: ${preview.summary.books} ${preview.summary.books === 1 ? "book" : "books"}. A safety copy of your previous library was saved in this browser.`
                });
                render();
                view.announce("Your library was restored from the backup.");
                return result;
            }
            if (result.error === "invalid-backup") {
                set({ importPreview: null, importError: { fileName: preview.fileName, error: result.backupError, problems: result.problems ?? [] } });
                return result;
            }
            if (result.error === "conflict" && result.conflict?.code === "library-changed") {
                // Nothing was replaced; the latest library is shown. Ask again.
                set({ importPreview: { ...preview, revision: state.snapshot.revision, changedElsewhere: true } });
                view.focusImportPanel?.();
                return result;
            }
            addMessage(restoreErrorMessage(result, state.snapshot.status));
            render();
            return result;
        });
    }

    function dismiss(messageId) {
        const message = state.messages.find((m) => String(m.id) === String(messageId));
        if (!message) return;
        dismissed.add(message.text);
        set({ messages: state.messages.filter((m) => m !== message) });
    }

    // ---- Actions from buttons ------------------------------------------------------

    /**
     * @param {string} name  a data-action value (view.js ACTIONS)
     * @param {{ id?: string | null }} [data]  data-id: a book ID, or a message ID
     */
    function handleAction(name, data = {}) {
        const id = data.id ?? null;
        switch (name) {
            case ACTIONS.FAVORITE: return toggleFavorite(id);
            case ACTIONS.EDIT: return startEdit(id);
            case ACTIONS.DELETE: return removeBook(id);
            case ACTIONS.RETRY: return exclusive(loadLibrary);
            case ACTIONS.RELOAD_PAGE: return ui.reloadPage();
            case ACTIONS.MEMORY_SESSION: return startMemorySession();
            case ACTIONS.DOWNLOAD_BACKUP: return download(store.exportFile(), { backup: true });
            case ACTIONS.DOWNLOAD_RECOVERY: return download(store.recoveryDownload());
            case ACTIONS.START_FRESH:
                return ui.confirm(CONFIRM.startFresh) ? recoveryOp("start-fresh") : undefined;
            case ACTIONS.RESTORE_LEGACY:
                return ui.confirm(CONFIRM.restoreLegacy) ? recoveryOp("restore-legacy") : undefined;
            case ACTIONS.DISCARD_UNFINISHED: return discardUnfinished();
            case ACTIONS.FLOW_DOWNLOAD: return flowDownload();
            case ACTIONS.FLOW_CONTINUE: return flowContinue();
            case ACTIONS.FLOW_CANCEL: return set({ flow: null });
            case ACTIONS.USE_LATEST: return useLatest(id);
            case ACTIONS.DISMISS: return dismiss(id);
            case ACTIONS.CLEAR_SEARCH: return clearSearch();
            case ACTIONS.CLEAR_FILTER: return clearFilter();
            case ACTIONS.EXPORT_LIBRARY: return exportLibrary();
            case ACTIONS.CHOOSE_IMPORT: return chooseImport();
            case ACTIONS.CONFIRM_IMPORT: return confirmImport();
            case ACTIONS.CANCEL_IMPORT: return cancelImport();
            default: return undefined;
        }
    }

    return {
        start,
        submitForm,
        startEdit,
        cancelEdit,
        search,
        clearSearch,
        resetSearch,
        setFilter,
        exportLibrary,
        chooseImport,
        chooseImportFile,
        confirmImport,
        cancelImport,
        handleAction,
        externalChange,
        /** The current app state (read-only; for tests and debugging). */
        getState: () => state
    };
}
