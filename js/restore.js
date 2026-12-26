// Import of a backup file made by Export: a FULL RESTORE, never a merge.
//
// parseBackup() checks the whole file before anything can change and either
// refuses it (with reasons Lily can understand) or returns the library and
// Heart Jar exactly as they were exported, plus a summary for the preview.
// restoreLibrary() is the library operation the store applies (see
// store.restoreBackup, which runs it through the normal save path: lock,
// pre-write checks, Heart Jar journal, rollback).
//
// Strict on purpose: a backup is something this app wrote, so anything that
// is not exactly how the app stores it (a missing field, an invalid value, a
// duplicate ID, a Read book with no Heart Jar record) means the file was
// damaged or edited, and nothing is imported. Unknown fields are the
// exception: they are kept (in each book's or record's `extra`), never
// dropped, and listed in the preview.
//
// Pure module: no storage, no DOM. Imported text is only ever data.

import { EXPORT_APP } from "./backup.js";
import { SCHEMA_VERSION, normalizeLibrary } from "./legacy.js";
import { normalizeBook, isPlainObject, BOOK_FIELDS, displayTitle, safeClone } from "./book.js";
import { normalizeHeartsRecord, isNewerHeartsRecord, mergeHeartRecords, markIneligible, heartCount, HEARTS_VERSION } from "./hearts.js";
import { isValidTimestamp } from "./dates.js";
import { isValidId } from "./ids.js";

/** Larger files are refused before they are read (a whole library is far smaller). */
export const MAX_BACKUP_BYTES = 10 * 1024 * 1024;

const FILE_FIELDS = new Set(["app", "schemaVersion", "exportedAt", "library", "hearts"]);
// Fields that describe one browser's storage, not the library. Exports leave
// them out; if a file has them anyway they are not imported.
const STORAGE_ONLY = Object.freeze(["revision", "savedAt", "heartTx"]);
// Normalization notes that still mean "imported exactly": unknown fields kept.
const KEPT_CODES = new Set(["unknown-field-preserved", "unsafe-key-renamed"]);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const copy = (value) => JSON.parse(JSON.stringify(value));

const FIELD_NAMES = Object.freeze({
    id: "ID", title: "title", author: "author", series: "series", genre: "genre", status: "Read/Unread status",
    rating: "rating", lastRead: "Last Read date", favorite: "favorite setting", createdAt: "date added", updatedAt: "date changed",
    extra: "extra information", rejected: "kept values", read: "old read setting"
});

// The same names with "a", "an" or no article, for "has {field} that ...".
const A_FIELD = Object.freeze({
    id: "an ID", title: "a title", author: "an author", series: "a series", genre: "a genre", status: "a Read/Unread status",
    rating: "a rating", lastRead: "a Last Read date", favorite: "a favorite setting", createdAt: "a date added",
    updatedAt: "a date changed", extra: "extra information", rejected: "kept values", read: "an old read setting"
});

const BOOK_PROBLEMS = Object.freeze({
    "invalid-id": "has an ID that isn't valid",
    "duplicate-id": "has the same ID as another book",
    "invalid-type": "has {field} that isn't text",
    "invalid-date": "has a Last Read date that isn't a real date",
    "date-repaired": "has a Last Read date that isn't stored the way this app saves it",
    "invalid-status": "has a Read/Unread status that isn't “read” or “unread”",
    "invalid-rating": "has a rating that isn't a whole number from 1 to 5",
    "legacy-empty-rating": "has a rating that isn't a whole number from 1 to 5",
    "invalid-favorite": "has a favorite setting that isn't true or false",
    "invalid-timestamp": "has {field} that isn't a valid date and time",
    "legacy-text-artifact": "has {field} that was saved by mistake (“undefined”)",
    "legacy-field-superseded": "has an old read setting next to its status"
});

function bookLabel(entry, index) {
    const title = isPlainObject(entry) && typeof entry.title === "string" && entry.title.trim() !== ""
        ? displayTitle({ title: entry.title.trim() })
        : null;
    return title ? `Book ${index + 1} (“${title}”)` : `Book ${index + 1}`;
}

function refuse(error, problems = []) {
    return { ok: false, error, problems };
}

/** Never called for a valid backup (every book keeps its own ID). */
function noNewIds() {
    throw new Error("restore: a backup book needed a new ID");
}

/** Checks one exported book. Returns problem texts ([] = imported exactly). */
function checkBook(entry, index, seenIds, now) {
    const where = bookLabel(entry, index);
    if (!isPlainObject(entry)) return [`${where} isn't a book record.`];
    const problems = [];
    for (const field of BOOK_FIELDS) {
        if (!hasOwn(entry, field)) problems.push(`${where} is missing its ${FIELD_NAMES[field]}.`);
    }
    if (problems.length > 0) return problems;
    if (!isValidId(entry.id)) return [`${where} ${BOOK_PROBLEMS["invalid-id"]}.`];
    if (seenIds.has(entry.id)) return [`${where} ${BOOK_PROBLEMS["duplicate-id"]}.`];
    seenIds.add(entry.id);

    const { book, issues } = normalizeBook(entry, { now, generateId: noNewIds, isIdTaken: () => false });
    for (const issue of issues) {
        if (KEPT_CODES.has(issue.code)) continue;
        const structural = issue.field === "extra" || issue.field === "rejected";
        const template = (!structural && BOOK_PROBLEMS[issue.code]) || "has {field} that isn't valid";
        problems.push(`${where} ${template.replace("{field}", A_FIELD[issue.field] ?? `a value (${issue.field ?? "unknown"})`)}.`);
    }
    if (problems.length > 0) return problems;
    // Exactly as exported: normalizing may not change any value (for example
    // trim spaces or turn "4" into 4).
    for (const field of BOOK_FIELDS) {
        if (JSON.stringify(book[field]) !== JSON.stringify(entry[field])) {
            problems.push(`${where} has ${A_FIELD[field]} that isn't stored the way this app saves it.`);
        }
    }
    return problems;
}

function heartsProblems(issues) {
    const problems = [];
    for (const issue of issues) {
        if (KEPT_CODES.has(issue.code)) continue;
        if (issue.code === "invalid-entry") problems.push(`The Heart Jar has an entry that isn't valid (${issue.detail}).`);
        else if (issue.code === "awarded-overrides-ineligible") problems.push(`The Heart Jar lists a book (${issue.detail}) as both earning a heart and not able to earn one.`);
        else if (issue.code === "unexpected-version") problems.push("The Heart Jar's version is missing or not recognized.");
        else problems.push(`The Heart Jar ${issue.code === "invalid-section" ? `section “${issue.detail}” isn't valid` : "isn't valid"}.`);
    }
    return problems;
}

/** Keeps a value in `extra` without overwriting anything ("#2", "#3", ... on collision). */
function keepExtra(extra, key, value) {
    let k = key;
    for (let n = 2; hasOwn(extra, k); n++) k = `${key}#${n}`;
    extra[k] = value;
    return k;
}

/**
 * Reads and checks a backup file. Nothing is changed by this.
 * @param {string} text  the file's contents
 * @param {{ now: Date }} ctx
 * @returns {{ ok: true, backup: { library: object, hearts: object, exportedAt: string }, summary: object }
 *         | { ok: false, error: string, problems: string[] }}
 *   error: "too-large" | "not-json" | "legacy-list" | "not-a-backup" |
 *          "newer-version" | "unsupported-version" | "missing-parts" |
 *          "invalid-books" | "invalid-hearts" | "inconsistent"
 */
export function parseBackup(text, { now }) {
    if (typeof text !== "string") return refuse("not-json");
    if (text.length > MAX_BACKUP_BYTES) return refuse("too-large");
    let file;
    try {
        file = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
        return refuse("not-json");
    }
    if (Array.isArray(file)) return refuse("legacy-list");
    if (!isPlainObject(file) || file.app !== EXPORT_APP) return refuse("not-a-backup");

    // Versions first: a newer backup is reported as such, whatever else differs.
    if (typeof file.schemaVersion === "number" && file.schemaVersion > SCHEMA_VERSION) return refuse("newer-version");
    if (isPlainObject(file.library) && typeof file.library.schemaVersion === "number" && file.library.schemaVersion > SCHEMA_VERSION) return refuse("newer-version");
    if (isNewerHeartsRecord(file.hearts)) return refuse("newer-version");
    if (hasOwn(file, "schemaVersion") && file.schemaVersion !== SCHEMA_VERSION) return refuse("unsupported-version");

    const missing = [];
    if (!hasOwn(file, "schemaVersion")) missing.push("its format version");
    if (!isValidTimestamp(file.exportedAt)) missing.push("the date it was exported");
    if (!isPlainObject(file.library)) missing.push("the library");
    else {
        if (file.library.schemaVersion !== SCHEMA_VERSION) missing.push("the library's format version");
        if (!Array.isArray(file.library.books)) missing.push("the list of books");
        if (!Array.isArray(file.library.unrecognized)) missing.push("the list of kept entries");
        if (!isPlainObject(file.library.heartIneligible)) missing.push("the Heart Jar notes in the library");
    }
    if (!isPlainObject(file.hearts)) missing.push("the Heart Jar");
    if (missing.length > 0) return refuse("missing-parts", missing.map((part) => `It doesn't include ${part}.`));

    // Books: every one exactly as this app stores it.
    const seenIds = new Set();
    const bookProblems = file.library.books.flatMap((entry, index) => checkBook(entry, index, seenIds, now));
    if (bookProblems.length > 0) return refuse("invalid-books", bookProblems);

    const libraryInput = { ...file.library };
    for (const key of STORAGE_ONLY) delete libraryInput[key];
    const normalized = normalizeLibrary(libraryInput, { now, generateId: noNewIds });
    if (!normalized.ok) return refuse("missing-parts", ["The library isn't in a format this app can read."]);
    const libraryProblems = normalized.report.issues
        .filter((issue) => !KEPT_CODES.has(issue.code))
        .map((issue) => (issue.field === "heartIneligible"
            ? "The library's Heart Jar notes include an entry that isn't valid."
            : `The library's ${issue.field ?? "data"} isn't valid.`));
    if (libraryProblems.length > 0) return refuse("invalid-books", libraryProblems);
    const library = normalized.library;
    library.heartIneligible ??= {};

    // Heart Jar: exactly as exported. A save journal (`tx`) describes one
    // browser's storage, so it is not imported.
    const { tx: _journal, ...heartsInput } = file.hearts;
    if (heartsInput.version !== HEARTS_VERSION) return refuse("invalid-hearts", ["The Heart Jar's version is missing or not recognized."]);
    const hearts = normalizeHeartsRecord(heartsInput);
    const problems = heartsProblems(hearts.issues);
    if (problems.length > 0) return refuse("invalid-hearts", problems);

    // Consistency: every Read book has a Heart Jar record (a heart, or a note
    // that it can't earn one), as the app always keeps it.
    const unmatched = library.books
        .map((book, index) => ({ book, index }))
        .filter(({ book }) => book.status === "read" &&
            !hasOwn(hearts.record.awarded, book.id) && !hasOwn(hearts.record.ineligible, book.id) && !hasOwn(library.heartIneligible, book.id))
        .map(({ book, index }) => `${bookLabel(book, index)} is marked Read but has no Heart Jar record.`);
    if (unmatched.length > 0) return refuse("inconsistent", unmatched);

    // Unknown top-level fields are kept in the library's `extra`, never dropped.
    const preservedFields = [];
    const unknownTop = Object.keys(file).filter((key) => !FILE_FIELDS.has(key));
    if (unknownTop.length > 0) {
        library.extra = { ...(library.extra ?? {}) };
        for (const key of unknownTop) keepExtra(library.extra, `backupFile:${key}`, safeClone(file[key]));
        preservedFields.push(...unknownTop);
    }
    const bookExtras = library.books.filter((b) => isPlainObject(b.extra) && Object.keys(b.extra).length > 0).length;

    return {
        ok: true,
        backup: { library, hearts: hearts.record, exportedAt: file.exportedAt },
        summary: {
            exportedAt: file.exportedAt,
            books: library.books.length,
            read: library.books.filter((b) => b.status === "read").length,
            unread: library.books.filter((b) => b.status === "unread").length,
            favorites: library.books.filter((b) => b.favorite).length,
            hearts: heartCount(hearts.record),
            unrecognized: library.unrecognized.length,
            booksWithExtra: bookExtras,
            preservedFields
        }
    };
}

/**
 * The library operation for a full restore (see library.js for the
 * operation contract). The library becomes exactly the backup's. The Heart
 * Jar keeps every heart ever earned: the backup's and the current ones
 * (hearts are permanent, and IDs that earned one are never reused).
 * @param {{ library: object, hearts: object }} backup  from parseBackup
 */
export function restoreLibrary(backup) {
    return (state) => {
        const library = copy(backup.library);
        const hearts = markIneligible(mergeHeartRecords(state.hearts, backup.hearts), library.heartIneligible ?? {});
        return { changed: true, library, hearts, awarded: [], report: { books: library.books.length } };
    };
}
