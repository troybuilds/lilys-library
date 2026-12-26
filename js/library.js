// Pure library operations and Heart Jar bookkeeping.
//
// State: { library, hearts }
//   library: { schemaVersion, books, unrecognized, migration, heartIneligible, extra? }
//   hearts:  the Heart Jar record (see hearts.js)
//
// Each operation is a function `(state, ctx) => result` so the storage layer
// can re-apply it to the latest stored state (see store.js). ctx is
// { now: Date, today: "YYYY-MM-DD", generateId }.
//
// Results:
//   { changed: true,  library, hearts, awarded: [bookId...], ... }
//   { changed: false, library, hearts, awarded: [] }      nothing to do
//   { conflict: { code, id, current? } }                   refused (D6)
//   { errors: { field: message } }                         validation failed
//
// Invariant maintained by every operation: each Read book's ID is either
// awarded a heart or marked ineligible.

import { createBook, updateBook } from "./book.js";
import { normalizeLibrary, SCHEMA_VERSION } from "./legacy.js";
import {
    createHeartsRecord,
    maybeAwardHeart,
    markIneligible,
    mergeHeartRecords,
    normalizeHeartsRecord,
    legacyIneligibilityReason,
    INELIGIBLE_REASONS
} from "./hearts.js";
import { isValidTimestamp } from "./dates.js";

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function emptyLibrary(migration = null) {
    return { schemaVersion: SCHEMA_VERSION, books: [], unrecognized: [], migration, heartIneligible: {} };
}

/** Every ID ever used: current books plus any ID the Heart Jar remembers. */
export function knownIds(state) {
    const ids = new Set(state.library.books.map((b) => b.id));
    for (const id of Object.keys(state.hearts.awarded)) ids.add(id);
    for (const id of Object.keys(state.hearts.ineligible)) ids.add(id);
    for (const id of Object.keys(state.library.heartIneligible ?? {})) ids.add(id);
    return ids;
}

function unchanged(state, extra = {}) {
    return { changed: false, library: state.library, hearts: state.hearts, awarded: [], ...extra };
}

function replaceBook(library, index, book) {
    const books = library.books.slice();
    books[index] = book;
    return { ...library, books };
}

// ---- Operations -------------------------------------------------------------

/** Adds a new book. A book created as Read earns one heart. */
export function addBook(input) {
    return (state, ctx) => {
        const taken = knownIds(state);
        const result = createBook(input, {
            now: ctx.now,
            today: ctx.today,
            generateId: ctx.generateId,
            isIdTaken: (id) => taken.has(id)
        });
        if (!result.ok) return { errors: result.errors };
        const award = maybeAwardHeart(state.hearts, result.book, ctx.now);
        return {
            changed: true,
            library: { ...state.library, books: [...state.library.books, result.book] },
            hearts: award.record,
            awarded: award.awarded ? [result.book.id] : [],
            bookId: result.book.id
        };
    };
}

/**
 * Edits a book. `expectedUpdatedAt` is the `updatedAt` of the version the
 * edit form was opened on; if the stored book has changed since (another tab),
 * the edit is refused instead of overwriting (D6).
 */
export function editBook(id, changes, expectedUpdatedAt) {
    if (!isValidTimestamp(expectedUpdatedAt)) {
        throw new TypeError("editBook needs the updatedAt of the version being edited");
    }
    return (state, ctx) => {
        const index = state.library.books.findIndex((b) => b.id === id);
        if (index === -1) return { conflict: { code: "deleted-elsewhere", id } };
        const book = state.library.books[index];
        if (book.updatedAt !== expectedUpdatedAt) return { conflict: { code: "changed-elsewhere", id, current: book } };

        const result = updateBook(book, changes, { now: ctx.now, today: ctx.today });
        if (!result.ok) return { errors: result.errors };
        if (!result.changed) return unchanged(state);
        const award = maybeAwardHeart(state.hearts, result.book, ctx.now);
        return {
            changed: true,
            library: replaceBook(state.library, index, result.book),
            hearts: award.record,
            awarded: award.awarded ? [id] : []
        };
    };
}

/** Sets (not toggles) the favorite flag, so re-applying it is harmless. */
export function setFavorite(id, value) {
    if (typeof value !== "boolean") throw new TypeError("setFavorite needs true or false");
    return (state, ctx) => {
        const index = state.library.books.findIndex((b) => b.id === id);
        if (index === -1) return unchanged(state, { notFound: id });
        const result = updateBook(state.library.books[index], { favorite: value }, { now: ctx.now, today: ctx.today });
        if (!result.ok) return { errors: result.errors };
        if (!result.changed) return unchanged(state);
        return { changed: true, library: replaceBook(state.library, index, result.book), hearts: state.hearts, awarded: [] };
    };
}

/**
 * Deletes a book from the LATEST stored state, even if it was edited in
 * another tab (D7; the UI asks for confirmation first). Its heart, if any,
 * is permanent and stays in the Heart Jar.
 */
export function deleteBook(id) {
    return (state) => {
        const index = state.library.books.findIndex((b) => b.id === id);
        if (index === -1) return unchanged(state, { notFound: id });
        const books = state.library.books.filter((_, i) => i !== index);
        return { changed: true, library: { ...state.library, books }, hearts: state.hearts, awarded: [] };
    };
}

/**
 * Adds books from a backup (the Phase 2 core of import; Phase 5 adds the
 * file handling and merge choices).
 *
 * - A book whose ID is already in the library is not added (reported).
 * - A book whose ID only exists in the Heart Jar (deleted earlier) comes back
 *   with the same ID, so its heart (if any) still counts once.
 * - For each added book, by its exact ID, whatever its status:
 *     1. a valid award in the backup's Heart Jar is carried (permanent hearts
 *        travel with the book, even if it is Unread now);
 *     2. otherwise an ineligibility mark from the backup is kept, with its
 *        original reason (from the backup library's `heartIneligible` or the
 *        backup Heart Jar's `ineligible`);
 *     3. otherwise a Read or previously-read book is marked "imported-read".
 *   Marks are written to BOTH the Heart Jar and the library, so no later
 *   recovery can award a heart to an imported book.
 *
 * @param {{ books: unknown, hearts?: unknown }} payload  `books` is a v2
 *   library envelope or an array of book records.
 */
export function importBooks(payload) {
    return (state, ctx) => {
        const currentIds = new Set(state.library.books.map((b) => b.id));
        const allIds = knownIds(state);
        const generateId = (isTaken) => ctx.generateId((id) => isTaken(id) || allIds.has(id));
        const normalized = normalizeLibrary(payload?.books, { now: ctx.now, generateId });
        if (!normalized.ok) return { errors: { import: normalized.error } };
        const backupHearts = normalizeHeartsRecord(payload?.hearts).record;
        const backupMarks = normalized.library.heartIneligible ?? {};

        const added = [];
        const skippedExisting = [];
        const carried = createHeartsRecord();
        const marks = {};
        for (const book of normalized.library.books) {
            if (currentIds.has(book.id)) {
                skippedExisting.push(book.id);
                continue;
            }
            currentIds.add(book.id);
            added.push(book);
            if (hasOwn(backupHearts.awarded, book.id)) {
                carried.awarded[book.id] = backupHearts.awarded[book.id];
            } else if (hasOwn(backupMarks, book.id)) {
                marks[book.id] = backupMarks[book.id];
            } else if (hasOwn(backupHearts.ineligible, book.id)) {
                marks[book.id] = backupHearts.ineligible[book.id];
            } else if (book.status === "read" || legacyIneligibilityReason(book) !== null) {
                marks[book.id] = INELIGIBLE_REASONS.IMPORTED_READ;
            }
        }

        if (added.length === 0 && normalized.library.unrecognized.length === 0) {
            return unchanged(state, { report: { added: 0, skippedExisting, carriedAwards: [], markedIneligible: [] } });
        }
        const hearts = markIneligible(mergeHeartRecords(state.hearts, carried), marks);
        const library = {
            ...state.library,
            books: [...state.library.books, ...added],
            unrecognized: [...state.library.unrecognized, ...normalized.library.unrecognized],
            heartIneligible: { ...marks, ...state.library.heartIneligible }
        };
        return {
            changed: true,
            library,
            hearts,
            awarded: [],
            report: {
                added: added.length,
                skippedExisting,
                carriedAwards: Object.keys(carried.awarded),
                markedIneligible: Object.keys(marks)
            }
        };
    };
}

// ---- Heart Jar bookkeeping ----------------------------------------------------

/** Copies the library's ineligibility marks into the Heart Jar record. */
export function syncIneligible(state) {
    return markIneligible(state.hearts, state.library.heartIneligible ?? {});
}

/**
 * Recovery for a heart that went missing: a Read book that is neither
 * awarded nor marked ineligible in the Heart Jar OR in the library. Imported
 * and migrated books always carry a library mark, so they never qualify.
 * Never awards twice (maybeAwardHeart is idempotent per ID).
 * @returns {{ hearts: object, awarded: string[] }}
 */
export function reconcileHearts(state, now) {
    let hearts = state.hearts;
    const awarded = [];
    const libraryMarks = state.library.heartIneligible ?? {};
    for (const book of state.library.books) {
        if (book.status !== "read" || hasOwn(libraryMarks, book.id)) continue;
        const result = maybeAwardHeart(hearts, book, now);
        if (result.awarded) {
            hearts = result.record;
            awarded.push(book.id);
        }
    }
    return { hearts, awarded };
}

/**
 * A new Heart Jar record for when the stored one is missing or damaged (D3):
 * every Read or previously-read book is marked ineligible, so nothing is
 * awarded retroactively. The count restarts at zero.
 */
export function rebuildHearts(library) {
    const marks = { ...(library.heartIneligible ?? {}) };
    for (const book of library.books) {
        if (!hasOwn(marks, book.id) && legacyIneligibilityReason(book)) marks[book.id] = INELIGIBLE_REASONS.HEARTS_REBUILT;
    }
    return markIneligible(createHeartsRecord(), marks);
}

/**
 * After an automatic repair gave some books new IDs (duplicate or invalid
 * IDs), a finished book under a new ID must not look like a new completion:
 * it is marked ineligible so reconciliation can never award it.
 * @param {object} library  the repaired library
 * @param {unknown[]} rawEntries  the stored book entries before repair
 */
export function markRegeneratedIds(library, rawEntries) {
    const originalIds = new Set(
        (Array.isArray(rawEntries) ? rawEntries : [])
            .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string")
            .map((entry) => entry.id)
    );
    const marks = { ...(library.heartIneligible ?? {}) };
    let changed = false;
    for (const book of library.books) {
        if (originalIds.has(book.id) || hasOwn(marks, book.id) || !legacyIneligibilityReason(book)) continue;
        marks[book.id] = INELIGIBLE_REASONS.REPAIRED_ID;
        changed = true;
    }
    return changed ? { ...library, heartIneligible: marks } : library;
}

/** True if two records differ in awards or ineligibility marks. */
export function heartsDiffer(a, b) {
    const canon = (record) => JSON.stringify([
        Object.entries(record.awarded).sort(),
        Object.entries(record.ineligible).sort()
    ]);
    return canon(a) !== canon(b);
}
