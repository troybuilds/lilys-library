// Everything the app says to Lily about the store's notices, save results and
// refused recovery actions. Pure module: it returns plain data, never markup.
//
// A message is { tone: "info" | "success" | "warning" | "error", text,
// actions?: [{ action, label }] }.
//
// Some notices describe a lasting state (read-only, recovery, memory-only...).
// Those are explained by the status banner (view.js), not as messages, so
// noticeMessage() returns null for them.

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Notices that the status banner explains instead of a message. */
export const BANNER_NOTICES = Object.freeze(new Set([
    "incomplete-save:unresolved",
    "reload-required",
    "load-interrupted",
    "lock-unavailable",
    "storage-write-blocked",
    "storage-full",
    "memory-only",
    "damaged-data",
    "quarantine-failed",
    "save-failed",
    "legacy-backup-failed",
    "repair-not-saved",
    "repair-pending",
    "hearts-damaged-not-preserved"
]));

/**
 * The message for a store notice, or null if the banner covers it (or it
 * needs no message).
 */
export function noticeMessage(notice) {
    switch (notice.code) {
        case "fresh-start":
            return { tone: "info", text: "Welcome to your library! Add your first book to get started." };
        case "migrated": {
            const parts = [`Your library was upgraded to the new version. ${plural(notice.books ?? 0, "book was", "books were")} brought over.`];
            if (notice.unrecognized > 0) {
                parts.push(`${plural(notice.unrecognized, "saved entry", "saved entries")} couldn't be read as a book and ${notice.unrecognized === 1 ? "was" : "were"} kept safely, not deleted.`);
            }
            return { tone: "success", text: parts.join(" ") };
        }
        case "skipped-starter":
            return { tone: "info", text: "The sample books from the earlier version weren't brought over, so your library starts empty." };
        case "legacy-backed-up":
            return { tone: "info", text: "A copy of your library from the earlier version was kept in this browser." };
        case "repaired":
            return { tone: "info", text: "Some saved book details needed a small automatic repair. A copy from before the repair was kept in this browser." };
        case "hearts-damaged":
            return { tone: "warning", text: "Your Heart Jar data was damaged, so it was set up again. A copy of the damaged data was kept in this browser." };
        case "hearts-rebuilt":
            return { tone: "info", text: "Your Heart Jar was set up again. Books you'd already read don't add hearts." };
        case "hearts-not-saved":
            return { tone: "warning", text: "A Heart Jar update couldn't be saved yet. It will be tried again next time." };
        case "hearts-recovered":
            return { tone: "info", text: `${plural(notice.awarded?.length ?? 0, "missing heart was", "missing hearts were")} put back in your Heart Jar.` };
        case "incomplete-save":
            if (notice.resolved !== true) return null; // the banner explains it
            return {
                tone: "success",
                text: (notice.restored?.length ?? 0) > 0
                    ? `A save that didn't finish last time has now been completed. ${plural(notice.restored.length, "book was", "books were")} restored.`
                    : "A save that didn't finish last time has now been completed."
            };
        case "storage-may-be-full":
            return {
                tone: "warning",
                text: "Storage in this browser may be nearly full. Download a backup to keep your books safe.",
                actions: [{ action: "download-backup", label: "Download a backup" }]
            };
        case "journal-preserved":
            return { tone: "info", text: "A save that never finished was copied to a backup in this browser before continuing, so nothing in it was lost." };
        case "unfinished-save-discarded":
            return {
                tone: "info",
                text: notice.backupKey
                    ? "The unfinished save was set aside. A copy of it was kept in this browser."
                    : "The unfinished save was set aside without a copy in this browser, as you chose."
            };
        default:
            return null;
    }
}

/** True if the banner, not a message, explains this notice. */
export function isBannerNotice(notice) {
    if (notice.code === "incomplete-save") return notice.resolved !== true;
    return BANNER_NOTICES.has(notice.code);
}

const SAVE_FAILED = "This change couldn't be saved. Please try again.";

/**
 * The message for a save (commit) that did not succeed.
 * @param {object} result  the store's commit result (ok: false)
 * @param {string} statusAfter  the store's status after the save
 */
export function commitErrorMessage(result, statusAfter) {
    if (result.incomplete) {
        return { tone: "error", text: "Your change may not have been fully saved. Reload your library to finish it. Nothing will be lost." };
    }
    if (result.error === "conflict") {
        const code = result.conflict?.code;
        if (code === "busy" || code === "lock-unavailable") {
            return { tone: "warning", text: "Your library is being saved in another tab. Please try again in a moment." };
        }
        if (code === "changed-elsewhere") {
            return {
                tone: "warning",
                text: "This book was changed in another tab, so your edit wasn't saved. Your typing is still in the form.",
                actions: [{ action: "use-latest", label: "Show the latest version" }]
            };
        }
        if (code === "deleted-elsewhere") {
            return { tone: "warning", text: "This book was deleted in another tab, so your edit wasn't saved. Your typing is still in the form; you can add it as a new book." };
        }
        if (statusAfter === "read-only") {
            return { tone: "warning", text: "Your library changed in another tab while saving, so this change wasn't saved. Reload to see the latest version." };
        }
        return { tone: "warning", text: "Your library changed in another tab, so this change wasn't saved. The latest version is shown now. Please try again." };
    }
    switch (result.error) {
        case "invalid":
            return { tone: "error", text: "Please check the highlighted details." };
        case "quota":
            return {
                tone: "error",
                text: "This browser's storage is full, so this change wasn't saved. Download a backup to keep your books safe.",
                actions: [{ action: "download-backup", label: "Download a backup" }]
            };
        case "unavailable":
            return { tone: "error", text: "This browser stopped allowing saves, so this change wasn't saved." };
        case "reload-required":
            return { tone: "warning", text: "This change wasn't saved because your library needs to be reloaded first." };
        case "read-only":
        case "recovery":
        case "newer-version":
        case "busy":
        case "loading":
            return { tone: "warning", text: "Your library can't be changed right now. See the note at the top of the page." };
        default:
            return { tone: "error", text: SAVE_FAILED };
    }
}

/** The message for a refused recovery action (startFresh, restoreFromLegacy, discardUnfinishedSave, startMemorySession). */
export function refusalMessage(result) {
    switch (result.error) {
        case "no-legacy-data":
            return { tone: "warning", text: "There's no library from the earlier version in this browser to restore from." };
        case "newer-version":
            return { tone: "warning", text: "Your library was saved by a newer version of Lily's Library, so nothing was changed." };
        case "state-changed":
        case "library-is-healthy":
        case "not-in-recovery":
        case "no-unfinished-save":
            return { tone: "info", text: "Your library changed in the meantime, so nothing was done. The latest version is shown now." };
        case "conflict":
            return { tone: "warning", text: "Your library is being saved in another tab, so nothing was done. Please try again in a moment." };
        case "damaged-copy-not-saved":
            return { tone: "warning", text: "A safety copy of the damaged data couldn't be made, so nothing was changed." };
        case "journal-copy-not-saved":
            return { tone: "warning", text: "A safety copy of an unfinished save couldn't be made, so nothing was changed." };
        case "memory-session":
            return { tone: "info", text: "This isn't available while changes are kept in memory only." };
        case "storage-is-available":
            return { tone: "info", text: "Saving is working again, so there's no need to continue without saving." };
        case "quota":
            return { tone: "error", text: "This browser's storage is full, so nothing was changed." };
        case "unavailable":
            return { tone: "error", text: "This browser isn't allowing saves, so nothing was changed." };
        default:
            return { tone: "error", text: "That didn't work, and nothing was changed. Please try again." };
    }
}

// ---- Export and import (Phase 5) ------------------------------------------------

/** Why a chosen file can't be imported: a heading and a plain explanation. */
export const BACKUP_FILE_ERRORS = Object.freeze({
    "too-large": {
        title: "That file is too large to be a library backup.",
        text: "Please choose a backup file made with “Export Library”."
    },
    unreadable: {
        title: "That file couldn't be opened.",
        text: "Please try again, or choose another backup file."
    },
    "not-json": {
        title: "That file isn't a library backup.",
        text: "It couldn't be read as a backup: it may be damaged, or a different kind of file. Please choose a file made with “Export Library”."
    },
    "legacy-list": {
        title: "That file isn't a backup from this version.",
        text: "It looks like a list of books from the earlier version of the app, not a backup made with “Export Library”."
    },
    "not-a-backup": {
        title: "That file isn't a Lily's Library backup.",
        text: "Please choose a file made with “Export Library”."
    },
    "newer-version": {
        title: "That backup was made by a newer version of Lily's Library.",
        text: "This version can't read it safely. Reload the page to get the latest version, then try again."
    },
    "unsupported-version": {
        title: "That backup's format isn't supported.",
        text: "It doesn't say which version of the app made it in a way this version understands."
    },
    "missing-parts": {
        title: "That backup is incomplete.",
        text: "Some parts a backup always has are missing, so it may be damaged or edited:"
    },
    "invalid-books": {
        title: "Some books in that backup aren't valid.",
        text: "The file may be damaged or edited. Nothing was imported, so no book is lost or changed:"
    },
    "invalid-hearts": {
        title: "The Heart Jar in that backup isn't valid.",
        text: "The file may be damaged or edited:"
    },
    inconsistent: {
        title: "That backup doesn't fit together.",
        text: "Its books and Heart Jar don't match, so it may be damaged or edited:"
    }
});

/** The explanation for a refused backup file (unknown codes get a general one). */
export function backupFileError(code) {
    return BACKUP_FILE_ERRORS[code] ?? { title: "That file can't be imported.", text: "Please choose another backup file." };
}

/**
 * The message for an import (restore) that did not replace the library.
 * Returns null for refusals the import panel explains itself.
 */
export function restoreErrorMessage(result, statusAfter) {
    switch (result.error) {
        case "invalid-backup":
            return null; // shown in the import panel with its reasons
        case "safety-backup-failed":
            return {
                tone: "error",
                text: "Nothing was changed. A safety copy of your current library couldn't be saved in this browser (its storage may be full), so the import was stopped. Download a backup of your current library to keep it safe.",
                actions: [{ action: "download-backup", label: "Download a backup" }]
            };
        case "memory-session":
            return { tone: "info", text: "Importing isn't available while changes are kept in memory only, because your current books couldn't be kept safe first. Nothing was changed." };
        case "confirmation-required":
            return null;
        case "conflict":
            if (result.conflict?.code === "library-changed") return null; // the panel asks to confirm again
            return commitErrorMessage(result, statusAfter);
        default:
            return commitErrorMessage(result, statusAfter);
    }
}

// ---- Heart Jar (Phase 6) ----------------------------------------------------------

export const HEART_JAR_TEXT = Object.freeze({
    heading: "Lily's Heart Jar",
    caption: "Every eligible book earns a heart. Hearts stay forever.",
    empty: "Your jar is waiting for its first heart. Mark a book as Read to earn one."
});

/** "1 heart", "12 hearts". */
export function heartCountText(count) {
    return `${count} ${count === 1 ? "heart" : "hearts"}`;
}

/** What screen readers hear after a save earned `earned` hearts (`total` now in the jar). */
export function heartEarnedText(earned, total) {
    const what = earned === 1 ? "You earned a heart!" : `You earned ${earned} hearts!`;
    return `${what} Your jar now holds ${heartCountText(total)}.`;
}
