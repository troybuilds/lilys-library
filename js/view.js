// Builds the view model: a plain description of everything on the page,
// derived from the app state (controller.js). Pure module: no DOM, no
// storage, never mutates its input. render.js turns the result into DOM.
//
// App state:
//   snapshot          the store's latest snapshot (store.getState())
//   query             the applied search text
//   filter            the status filter: "all", "read" or "unread"
//   lastSaved         { id } of the book added or edited last, or null
//   importPreview     { fileName, text, summary, revision, changedElsewhere? } for a checked backup, or null
//   importError       { fileName, error, problems } for a refused backup file, or null
//   backupNote        { tone, text } after an export, or null
//   celebration       { token, earned } for the last save that earned hearts, or null
//   editing           { id, updatedAt } of the book in the form, or null
//   formErrors        { field: message } from the last save attempt
//   messages          [{ id, tone, text, actions? }] dismissible messages
//   saving            true while a save is in progress
//   flow              a recovery step waiting for a choice (see recoveryFlow)
//   backupDownloaded  true once a backup was downloaded in this view
//   today             local "YYYY-MM-DD" (the latest Last Read allowed)

import { displayTitle, displayAuthor, needsRating } from "./book.js";
import { formatDateOnly, todayDateOnly } from "./dates.js";
import { backupFileError, HEART_JAR_TEXT, heartCountText, heartEarnedText } from "./text.js";
import { findBooks, normalizeFilter } from "./search.js";

export const ACTIONS = Object.freeze({
    RETRY: "retry",
    RELOAD_PAGE: "reload-page",
    MEMORY_SESSION: "memory-session",
    DOWNLOAD_BACKUP: "download-backup",
    DOWNLOAD_RECOVERY: "download-recovery",
    RESTORE_LEGACY: "restore-legacy",
    START_FRESH: "start-fresh",
    DISCARD_UNFINISHED: "discard-unfinished",
    FLOW_DOWNLOAD: "flow-download",
    FLOW_CONTINUE: "flow-continue",
    FLOW_CANCEL: "flow-cancel",
    USE_LATEST: "use-latest",
    DISMISS: "dismiss",
    CLEAR_SEARCH: "clear-search",
    CLEAR_FILTER: "clear-filter",
    EXPORT_LIBRARY: "export-library",
    CHOOSE_IMPORT: "choose-import",
    CONFIRM_IMPORT: "confirm-import",
    CANCEL_IMPORT: "cancel-import",
    FAVORITE: "favorite",
    EDIT: "edit",
    DELETE: "delete"
});

const action = (name, label) => ({ action: name, label });

function lastNotice(snapshot, code) {
    const notices = snapshot.notices ?? [];
    for (let i = notices.length - 1; i >= 0; i--) if (notices[i].code === code) return notices[i];
    return null;
}

const has = (snapshot, code) => lastNotice(snapshot, code) !== null;

function hasBooks(snapshot) {
    return (snapshot.library?.books?.length ?? 0) > 0;
}

/** Why a read-only library is read-only, most important first. */
function readOnlyBanner(snapshot, state) {
    const reload = lastNotice(snapshot, "reload-required");
    if (reload) {
        const body = {
            "incomplete-save": "Your last change may not have been fully saved. Reload your library to finish it. Nothing will be lost.",
            "unresolved-save": "A change made in another tab hasn't finished saving. Reload your library to finish it. Nothing will be lost.",
            "changed-during-save": "Your library changed in another tab while saving. Reload your library to see the latest version."
        }[reload.reason] ?? "Reload your library to continue.";
        return { tone: "warning", title: "Your library needs to be reloaded", body: [body], actions: [action(ACTIONS.RETRY, "Reload my library")] };
    }

    if (snapshot.unfinishedSave) {
        const pending = snapshot.unfinishedSave.pending.length;
        const notice = lastNotice(snapshot, "incomplete-save");
        const body = [
            "A change from earlier didn't finish saving, and it couldn't be completed yet. Your library can't be changed until it is."
        ];
        if (pending > 0) {
            body.push(`${pending === 1 ? "1 book is" : `${pending} books are`} marked “Not saved yet”. ${pending === 1 ? "It is" : "They are"} shown here, but ${pending === 1 ? "isn't" : "aren't"} stored in this browser yet.`);
        }
        if (notice?.error === "quota") body.push("This browser's storage is full.");
        if (notice?.error === "unrestorable") body.push("Part of the saved change is damaged and can't be restored automatically.");
        body.push("Download a backup to keep everything shown here. If trying again doesn't help, you can set the unfinished save aside: a copy of it is kept in this browser first.");
        return {
            tone: "warning",
            title: "A save didn't finish",
            body,
            actions: [
                action(ACTIONS.RETRY, "Try again"),
                action(ACTIONS.DOWNLOAD_BACKUP, "Download a backup"),
                action(ACTIONS.DOWNLOAD_RECOVERY, "Download recovery data"),
                action(ACTIONS.DISCARD_UNFINISHED, "Set the unfinished save aside")
            ]
        };
    }

    if (has(snapshot, "repair-not-saved") || has(snapshot, "repair-pending")) {
        return {
            tone: "warning",
            title: "Your library needs a small repair",
            body: ["Some saved details needed an automatic repair that couldn't be saved yet. Your books are shown, but can't be changed until it is."],
            actions: [action(ACTIONS.RETRY, "Try again"), action(ACTIONS.DOWNLOAD_BACKUP, "Download a backup")]
        };
    }

    if (has(snapshot, "legacy-backup-failed")) {
        return {
            tone: "warning",
            title: "Your library couldn't be upgraded yet",
            body: [
                "A safety copy of your library from the earlier version couldn't be made, so nothing was changed.",
                "Your books are shown, but can't be changed until the upgrade can finish."
            ],
            actions: [action(ACTIONS.RETRY, "Try again"), action(ACTIONS.DOWNLOAD_RECOVERY, "Download the original data")]
        };
    }

    if (has(snapshot, "hearts-damaged-not-preserved")) {
        return {
            tone: "warning",
            title: "Your Heart Jar data is damaged",
            body: ["A safety copy of it couldn't be made, so nothing was changed. Your books are shown, but can't be changed for now."],
            actions: [action(ACTIONS.RETRY, "Try again"), action(ACTIONS.DOWNLOAD_RECOVERY, "Download the damaged data")]
        };
    }

    if (has(snapshot, "save-failed")) {
        const actions = [action(ACTIONS.RETRY, "Try again")];
        if (hasBooks(snapshot)) actions.push(action(ACTIONS.DOWNLOAD_BACKUP, "Download a backup"));
        if (snapshot.recovery?.source === "legacy") actions.push(action(ACTIONS.DOWNLOAD_RECOVERY, "Download the original data"));
        return {
            tone: "warning",
            title: "Your library couldn't be saved in this browser",
            body: ["Nothing was changed. Your books are shown, but can't be changed for now."],
            actions
        };
    }

    if (has(snapshot, "lock-unavailable")) {
        return {
            tone: "info",
            title: "Your library is busy in another tab",
            body: ["You can look at your books, but changes are paused for now."],
            actions: [action(ACTIONS.RETRY, "Try again")]
        };
    }

    return { tone: "info", title: "Viewing only", body: ["Your library can't be changed right now."], actions: [action(ACTIONS.RETRY, "Try again")] };
}

function recoveryBanner(snapshot) {
    const recovery = snapshot.recovery ?? {};
    const copied = Boolean(recovery.quarantineKey);
    if (recovery.source === "legacy") {
        return {
            tone: "error",
            title: "Your library from the earlier version couldn't be read",
            body: [
                "It hasn't been changed or deleted.",
                "Download it to keep a copy, then you can try again or start with an empty library. Starting fresh never deletes it."
            ],
            actions: [
                action(ACTIONS.DOWNLOAD_RECOVERY, "Download the original data"),
                action(ACTIONS.RETRY, "Try again"),
                action(ACTIONS.START_FRESH, "Start with an empty library")
            ]
        };
    }
    return {
        tone: "error",
        title: "Your saved library couldn't be read",
        body: [
            copied
                ? "Nothing has been deleted: a copy of the damaged data was kept in this browser."
                : "Nothing has been deleted, but a safety copy couldn't be made. Please download the damaged data before choosing an option.",
            "You can rebuild your library from the earlier version's data, if this browser has it, or start with an empty library."
        ],
        actions: [
            action(ACTIONS.DOWNLOAD_RECOVERY, "Download the damaged data"),
            action(ACTIONS.RESTORE_LEGACY, "Restore from the earlier version"),
            action(ACTIONS.START_FRESH, "Start with an empty library")
        ]
    };
}

function unavailableBanner(snapshot) {
    const actions = [];
    if (snapshot.memorySessionAvailable) actions.push(action(ACTIONS.MEMORY_SESSION, "Continue without saving"));
    actions.push(action(ACTIONS.RETRY, "Try again"));
    if (hasBooks(snapshot)) actions.push(action(ACTIONS.DOWNLOAD_BACKUP, "Download a backup"));
    if (has(snapshot, "storage-write-blocked")) {
        const body = [
            hasBooks(snapshot) ? "Your books are shown, but changes can't be saved." : "Changes can't be saved in this browser right now.",
            "This can happen in private browsing or when site data is blocked. You can continue without saving: changes are then kept only until this page is closed."
        ];
        const pending = snapshot.unfinishedSave?.pending.length ?? 0;
        if (pending > 0) {
            body.push(`${pending === 1 ? "1 book is" : `${pending} books are`} marked “Not saved yet”: a change from earlier didn't finish saving. ${pending === 1 ? "It is" : "They are"} included if you continue without saving, and in a backup.`);
        }
        return { tone: "error", title: "This browser isn't allowing Lily's Library to save", body, actions };
    }
    return {
        tone: "error",
        title: "This browser's storage can't be opened",
        body: [
            "Your saved books can't be read or saved right now. This can happen in private browsing or when site data is blocked.",
            "You can continue without saving: changes are then kept only until this page is closed."
        ],
        actions
    };
}

/**
 * The status banner, or null when everything is normal.
 * @returns {null | { tone, title, body: string[], actions: {action,label}[], flow?: object }}
 */
export function statusBanner(snapshot, state = {}) {
    let banner;
    if (snapshot.mode === "memory") {
        banner = {
            tone: "warning",
            title: "Changes aren't being saved",
            body: [
                "This browser isn't saving your library, so changes are kept only until this page is closed.",
                "Download a backup to keep them."
            ],
            actions: [action(ACTIONS.DOWNLOAD_BACKUP, "Download a backup")]
        };
    } else {
        switch (snapshot.status) {
            case "loading":
                banner = { tone: "info", title: "Opening your library…", body: [], actions: [] };
                break;
            case "ready":
                banner = null;
                break;
            case "busy":
                banner = {
                    tone: "info",
                    title: "Your library is busy in another tab",
                    body: ["Another tab was updating your library at the same moment, so nothing was shown or changed here yet."],
                    actions: [action(ACTIONS.RETRY, "Try again")]
                };
                break;
            case "newer-version":
                banner = {
                    tone: "warning",
                    title: "Your library was saved by a newer version",
                    body: ["This page is an older version of Lily's Library and can't show it. Nothing has been changed. Reload the page to get the latest version."],
                    actions: [action(ACTIONS.RELOAD_PAGE, "Reload the page")]
                };
                break;
            case "unavailable":
                banner = unavailableBanner(snapshot);
                break;
            case "recovery":
                banner = recoveryBanner(snapshot);
                break;
            case "read-only":
                banner = readOnlyBanner(snapshot, state);
                if (has(snapshot, "storage-full")) banner.body = [...banner.body, "This browser's storage is full."];
                if (snapshot.memorySessionAvailable) {
                    banner.actions = [...banner.actions, action(ACTIONS.MEMORY_SESSION, "Continue without saving")];
                }
                break;
            default:
                banner = { tone: "info", title: "Viewing only", body: [], actions: [action(ACTIONS.RETRY, "Try again")] };
        }
    }
    // While a refused recovery step waits for a choice, only its own
    // buttons are offered (Cancel returns to the usual ones).
    if (banner && state.flow) banner = { ...banner, actions: [], flow: recoveryFlow(state.flow) };
    return banner;
}

/**
 * A recovery action that was refused because a safety copy couldn't be made.
 * It may continue without the copy only after the data was downloaded, and
 * only with a second confirmation (controller.js).
 * flow: { op: "start-fresh" | "restore-legacy" | "discard-unfinished",
 *         reason: "damaged-copy-not-saved" | "journal-copy-not-saved", downloaded }
 */
export function recoveryFlow(flow) {
    const what = flow.reason === "journal-copy-not-saved" ? "the unfinished save" : "the damaged data";
    return {
        title: "A safety copy couldn't be made",
        body: [
            `Before going on, download ${what} so you keep a copy.`,
            "After it has downloaded, you can continue without a copy in this browser."
        ],
        actions: [
            action(ACTIONS.FLOW_DOWNLOAD, `Download ${what}`),
            { ...action(ACTIONS.FLOW_CONTINUE, "Continue without a copy"), disabled: flow.downloaded !== true },
            action(ACTIONS.FLOW_CANCEL, "Cancel")
        ]
    };
}

/** True when books can be added, edited, deleted and favorited. */
export function canEdit(state) {
    return state.snapshot.status === "ready" && state.saving !== true;
}

function bookCard(book, { pending, editable }) {
    const title = displayTitle(book);
    return {
        id: book.id,
        title,
        author: displayAuthor(book),
        series: book.series === "" ? "Standalone" : book.series,
        genre: book.genre === "" ? "Not recorded" : book.genre,
        status: book.status === "read" ? "Read" : "Unread",
        rating: book.rating === null ? "Not rated" : `${book.rating}/5`,
        needsRating: needsRating(book),
        lastRead: formatDateOnly(book.lastRead) || "Not Recorded",
        favorite: book.favorite === true,
        favoriteLabel: book.favorite === true ? `Remove ${title} from favorites` : `Add ${title} to favorites`,
        editLabel: `Edit ${title}`,
        deleteLabel: `Delete ${title}`,
        pending,
        disabled: !editable
    };
}

export const FILTER_LABELS = Object.freeze({ all: "All books", read: "Read", unread: "Unread" });

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

/** The search text as Lily typed it, single-spaced and trimmed (for messages). */
function shownQuery(state) {
    return typeof state.query === "string" ? state.query.replace(/\s+/g, " ").trim() : "";
}

/** Why no book is listed although the library has books. */
function noMatchText(query, filter) {
    if (query !== "" && filter !== "all") return `No ${filter} books match “${query}”.`;
    if (query !== "") return `No books match “${query}”.`;
    return filter === "read" ? "You haven't marked any books as Read yet." : "You have no Unread books right now.";
}

/** Buttons that undo whatever is hiding books. */
function undoActions(query, filter) {
    const actions = [];
    if (query !== "") actions.push(action(ACTIONS.CLEAR_SEARCH, "Clear search"));
    if (filter !== "all") actions.push(action(ACTIONS.CLEAR_FILTER, "Show all books"));
    return actions;
}

function findShown(state) {
    return findBooks(state.snapshot.library?.books ?? [], { query: state.query ?? "", filter: normalizeFilter(state.filter) });
}

/** The book list for the applied search and status filter. */
export function results(state) {
    const snapshot = state.snapshot;
    if (snapshot.status === "loading") return { empty: null, emptyActions: [], cards: [] };
    const books = snapshot.library?.books ?? [];
    const pendingIds = new Set(snapshot.mode === "persistent" ? snapshot.unfinishedSave?.pending ?? [] : []);
    const editable = canEdit(state);
    const found = findShown(state);
    const query = shownQuery(state);
    const filter = normalizeFilter(state.filter);
    let empty = null;
    let emptyActions = [];
    if (books.length === 0) {
        empty = "Your library is empty.";
    } else if (found.length === 0) {
        empty = noMatchText(query, filter);
        emptyActions = undoActions(query, filter);
    }
    return { empty, emptyActions, cards: found.map((book) => bookCard(book, { pending: pendingIds.has(book.id), editable })) };
}

/**
 * The search controls: the status filter buttons, whether "Clear" shows, the
 * number of books listed, and a note when the book just saved is hidden by
 * the current search or filter.
 */
export function searchControls(state) {
    const snapshot = state.snapshot;
    const filter = normalizeFilter(state.filter);
    const query = shownQuery(state);
    const filters = Object.entries(FILTER_LABELS).map(([value, label]) => ({ value, label, pressed: value === filter }));
    const controls = { filters, showClear: typeof state.query === "string" && state.query !== "", count: "", note: null };
    const books = snapshot.status === "loading" ? [] : snapshot.library?.books ?? [];
    if (books.length === 0) return controls;

    const found = findShown(state);
    controls.count = query === "" && filter === "all"
        ? plural(books.length, "book")
        : `Showing ${found.length} of ${plural(books.length, "book")}`;

    const saved = state.lastSaved ? books.find((b) => b.id === state.lastSaved.id) : undefined;
    if (saved && found.length > 0 && !found.includes(saved)) {
        controls.note = {
            text: `“${displayTitle(saved)}” is saved, but the current search or filter hides it.`,
            actions: undoActions(query, filter)
        };
    }
    return controls;
}

/** True when the library on screen can be downloaded as a backup. */
export function canExport(state) {
    const { status, mode } = state.snapshot;
    return mode === "memory" || status === "ready" || status === "read-only" || status === "unavailable";
}

/**
 * True when a backup can replace the library: it is saving normally (a
 * safety copy of the current books can be made first) and nothing else runs.
 */
export function canImport(state) {
    return canEdit(state) && state.snapshot.mode === "persistent";
}

const MAX_SHOWN_PROBLEMS = 5;

function previewModel(preview, state) {
    const s = preview.summary;
    const current = state.snapshot.library?.books?.length ?? 0;
    const lines = [
        `File: ${preview.fileName}`,
        `Exported on ${formatDateOnly(todayDateOnly(new Date(s.exportedAt)))}`,
        `${plural(s.books, "book")}: ${s.read} read, ${s.unread} unread`,
        `${plural(s.favorites, "favorite")}`,
        `${plural(s.hearts, "heart")} in its Heart Jar`
    ];
    const kept = [];
    if (s.unrecognized > 0) kept.push(`${plural(s.unrecognized, "saved entry", "saved entries")} that ${s.unrecognized === 1 ? "isn't a book is" : "aren't books are"} kept as they are.`);
    if (s.booksWithExtra > 0 || s.preservedFields.length > 0) kept.push("Extra details this version doesn't use are kept, not removed.");
    return {
        kind: "preview",
        title: "Replace your library with this backup?",
        notice: preview.changedElsewhere ? "Your library changed in another tab, so nothing was replaced. Please check the details again." : null,
        lines,
        kept,
        warning: `Importing replaces your whole current library (${plural(current, "book")}) with the ${plural(s.books, "book")} in this file. They are not combined. A safety copy of your current library is saved in this browser first, and hearts already in your Heart Jar are never removed.`,
        actions: [
            action(ACTIONS.CONFIRM_IMPORT, "Replace my library"),
            action(ACTIONS.EXPORT_LIBRARY, "Download my current library first"),
            action(ACTIONS.CANCEL_IMPORT, "Cancel")
        ].map((a) => ({ ...a, disabled: a.action === ACTIONS.CONFIRM_IMPORT && !canImport(state) }))
    };
}

function errorModel(error) {
    const message = backupFileError(error.error);
    const problems = error.problems.slice(0, MAX_SHOWN_PROBLEMS);
    if (error.problems.length > MAX_SHOWN_PROBLEMS) problems.push(`…and ${plural(error.problems.length - MAX_SHOWN_PROBLEMS, "more problem")}.`);
    return {
        kind: "error",
        title: message.title,
        notice: error.fileName ? `File: ${error.fileName}` : null,
        lines: [message.text],
        problems,
        kept: [],
        warning: "Nothing was imported, and your library wasn't changed.",
        actions: [action(ACTIONS.CHOOSE_IMPORT, "Choose another file"), action(ACTIONS.CANCEL_IMPORT, "Close")]
    };
}

/** The Backup & Restore section: its buttons, a note after an export, and the import panel. */
export function backupPanel(state) {
    const importable = canImport(state);
    let hint = null;
    if (!importable && state.snapshot.status !== "loading") {
        hint = state.snapshot.mode === "memory"
            ? "Importing isn't available while changes are kept in memory only."
            : "Importing is available when your library is saving normally.";
    }
    let panel = null;
    if (state.importError) panel = errorModel(state.importError);
    else if (state.importPreview) panel = previewModel(state.importPreview, state);
    return {
        exportDisabled: !canExport(state) || state.saving === true,
        importDisabled: !importable,
        hint,
        note: state.backupNote ? { ...state.backupNote } : null,
        panel
    };
}

/** At most this many hearts are drawn in the jar; the rest show as "+N more". */
export const MAX_DRAWN_HEARTS = 50;

// The jar shows only while a trustworthy library is on screen.
const JAR_HIDDEN_STATUSES = new Set(["loading", "busy", "recovery", "newer-version"]);

/**
 * Lily's Heart Jar. The count is the store's (snapshot.heartCount: every
 * heart ever earned, including those of deleted books); nothing here decides
 * whether a book earns one. `celebration` comes from a save that earned hearts.
 */
export function heartJar(state) {
    const snapshot = state.snapshot;
    const visible = snapshot.mode === "memory" || !JAR_HIDDEN_STATUSES.has(snapshot.status);
    const count = Number.isInteger(snapshot.heartCount) && snapshot.heartCount > 0 ? snapshot.heartCount : 0;
    const drawn = Math.min(count, MAX_DRAWN_HEARTS);
    // Passed on even while the jar is hidden, so the renderer can mark it seen
    // and never play it late.
    const celebration = state.celebration ? { token: state.celebration.token, earned: state.celebration.earned } : null;
    return {
        visible,
        heading: HEART_JAR_TEXT.heading,
        count,
        countText: heartCountText(count),
        caption: HEART_JAR_TEXT.caption,
        empty: count === 0 ? HEART_JAR_TEXT.empty : null,
        drawn,
        more: count - drawn,
        moreText: count > drawn ? `+${count - drawn} more` : null,
        celebration,
        announcement: celebration ? heartEarnedText(celebration.earned, count) : null
    };
}

export function form(state) {
    const editing = state.editing !== null && state.editing !== undefined;
    return {
        mode: editing ? "edit" : "add",
        heading: editing ? "Edit a Book" : "Add a Book",
        submitLabel: editing ? "Save Changes" : "Add Book",
        showCancel: editing,
        disabled: !canEdit(state),
        errors: { ...(state.formErrors ?? {}) },
        maxDate: state.today ?? ""
    };
}

/** The complete view model for render.js. */
export function buildViewModel(state) {
    return {
        status: state.snapshot.status,
        mode: state.snapshot.mode,
        banner: statusBanner(state.snapshot, state),
        messages: (state.messages ?? []).map((m) => ({ ...m })),
        form: form(state),
        results: results(state),
        search: searchControls(state),
        backup: backupPanel(state),
        heartJar: heartJar(state),
        searchDisabled: state.snapshot.status === "loading"
    };
}
