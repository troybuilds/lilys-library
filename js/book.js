// The v2 book model.
//
// Two layers:
//   normalizeBook      lenient: for loading, migrating and importing. Never
//                      throws on bad data and never drops information. Any
//                      value it has to replace is kept in `rejected`; unknown
//                      fields are kept in `extra`.
//   validateBookInput  strict: for saves from the form. Returns field-level
//                      error messages.
//
// Pure module: the clock (`now`) and ID generator are passed in.

import {
    isValidDateOnly,
    repairLegacyDate,
    todayDateOnly,
    compareDateOnly,
    toTimestamp,
    isValidTimestamp
} from "./dates.js";
import { isValidId } from "./ids.js";

export const STATUSES = Object.freeze(["read", "unread"]);

export const BOOK_FIELDS = Object.freeze([
    "id", "title", "author", "series", "genre", "status",
    "rating", "lastRead", "favorite", "createdAt", "updatedAt"
]);

/** Fields Lily can change through the app. */
export const EDITABLE_FIELDS = Object.freeze([
    "title", "author", "series", "genre", "status", "rating", "lastRead", "favorite"
]);

export const TEXT_LIMITS = Object.freeze({ title: 300, author: 300, series: 300, genre: 100 });

export const PLACEHOLDERS = Object.freeze({ title: "Untitled", author: "Unknown author" });

const FIELD_LABELS = Object.freeze({
    title: "Title", author: "Author", series: "Series", genre: "Genre",
    status: "Reading status", rating: "Rating", lastRead: "Last Read", favorite: "Favorite"
});

// Text that v1.0/v1.1 saved by mistake: its edit form copied a missing field
// into a text input, which stores the word "undefined" (verified by running
// the historical code; see tests/tools/simulate-history.mjs).
const LEGACY_TEXT_ARTIFACTS = new Set(["undefined", "null"]);

// Keys that can change how a JavaScript object behaves if copied by
// assignment. They are preserved under a renamed key, never assigned.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// `read` is the v1.1 name of `status`.
const HANDLED_KEYS = new Set([...BOOK_FIELDS, "extra", "rejected", "read"]);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function isPlainObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** "__proto__" becomes "unsafeKey:__proto__"; all other keys are unchanged. */
export function safeKey(key) {
    return UNSAFE_KEYS.has(key) ? `unsafeKey:${key}` : key;
}

/**
 * Deep-copies a JSON value so the result shares nothing with the input, and
 * renames unsafe keys at every depth (reported in `issues`).
 */
export function safeClone(value, issues = [], path = "") {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) return value.map((item, i) => safeClone(item, issues, `${path}[${i}]`));
    if (typeof value === "object") {
        const out = {};
        for (const key of Object.keys(value)) {
            const k = safeKey(key);
            if (k !== key) issues.push({ field: `${path}${path ? "." : ""}${key}`, code: "unsafe-key-renamed" });
            out[k] = safeClone(value[key], issues, `${path}${path ? "." : ""}${k}`);
        }
        return out;
    }
    return null; // undefined, functions, symbols: cannot come from JSON
}

// Records an original value without ever overwriting an earlier one.
function addRejected(rejected, key, value) {
    let k = key;
    let n = 2;
    while (hasOwn(rejected, k)) k = `${key}#${n++}`;
    rejected[k] = value;
}

function assertNormalizeContext(ctx) {
    if (!ctx || !(ctx.now instanceof Date) || !Number.isFinite(ctx.now.getTime())) {
        throw new TypeError("normalizeBook needs ctx.now (a valid Date)");
    }
    if (typeof ctx.generateId !== "function") {
        throw new TypeError("normalizeBook needs ctx.generateId (a function)");
    }
}

function orderedBook(fields, extra, rejected) {
    const book = {};
    for (const key of BOOK_FIELDS) book[key] = fields[key];
    if (extra && Object.keys(extra).length > 0) book.extra = extra;
    if (rejected && Object.keys(rejected).length > 0) book.rejected = rejected;
    return book;
}

/**
 * Lenient normalization of one stored or imported book.
 *
 * Deterministic for a given ctx; never mutates `raw`; idempotent
 * (normalizing its own output returns an equal object); a book that is
 * already valid v2 is returned unchanged, timestamps included.
 *
 * @param {unknown} raw
 * @param {object} ctx
 * @param {Date} ctx.now  migration/import time, used only for missing timestamps
 * @param {(isTaken: (id: string) => boolean) => string} ctx.generateId
 * @param {(id: string) => boolean} [ctx.isIdTaken]  true if another book owns the ID
 * @returns {{ book: object | null, issues: Array<{field: string|null, code: string}> }}
 *   `book` is null only when `raw` is not an object at all.
 */
export function normalizeBook(raw, ctx) {
    assertNormalizeContext(ctx);
    const issues = [];
    if (!isPlainObject(raw)) {
        return { book: null, issues: [{ field: null, code: "not-a-book-object" }] };
    }

    const isIdTaken = ctx.isIdTaken ?? (() => false);
    const clone = (value, field) => safeClone(value, issues, field);
    const rejected = {};
    const extra = {};

    // 1. Carry over earlier records of rejected values and unknown fields.
    if (hasOwn(raw, "rejected")) {
        if (isPlainObject(raw.rejected)) {
            Object.assign(rejected, clone(raw.rejected, "rejected"));
        } else {
            addRejected(rejected, "rejected", clone(raw.rejected, "rejected"));
            issues.push({ field: "rejected", code: "invalid-type" });
        }
    }
    if (hasOwn(raw, "extra")) {
        if (isPlainObject(raw.extra)) {
            Object.assign(extra, clone(raw.extra, "extra"));
        } else {
            addRejected(rejected, "extra", clone(raw.extra, "extra"));
            issues.push({ field: "extra", code: "invalid-type" });
        }
    }

    const reject = (field, value, code) => {
        addRejected(rejected, field, clone(value, field));
        issues.push({ field, code });
    };

    // 2. Known fields.
    const text = (field, { artifacts = false } = {}) => {
        const v = raw[field];
        if (!hasOwn(raw, field) || v === undefined || v === null) return "";
        if (typeof v === "string") {
            const trimmed = v.trim();
            if (artifacts && LEGACY_TEXT_ARTIFACTS.has(trimmed)) {
                reject(field, v, "legacy-text-artifact");
                return "";
            }
            return trimmed;
        }
        if (typeof v === "number" && Number.isFinite(v)) return String(v);
        reject(field, v, "invalid-type");
        return "";
    };

    let id;
    const rawId = hasOwn(raw, "id") ? raw.id : undefined;
    if (isValidId(rawId) && !isIdTaken(rawId)) {
        id = rawId;
    } else {
        id = ctx.generateId(isIdTaken);
        if (rawId === undefined) issues.push({ field: "id", code: "id-assigned" });
        else reject("id", rawId, isValidId(rawId) ? "duplicate-id" : "invalid-id");
    }

    const title = text("title");
    const author = text("author");
    const series = text("series", { artifacts: true });
    const genre = text("genre", { artifacts: true });

    let lastRead = "";
    if (hasOwn(raw, "lastRead")) {
        const v = raw.lastRead;
        if (v === undefined || v === null || v === "") {
            lastRead = "";
        } else if (isValidDateOnly(v)) {
            lastRead = v;
        } else {
            const repaired = repairLegacyDate(v);
            if (repaired) {
                lastRead = repaired;
                reject("lastRead", v, "date-repaired");
            } else {
                reject("lastRead", v, "invalid-date");
            }
        }
    }

    // Status: an explicit "read"/"unread" is kept as-is. Otherwise a valid
    // Last Read date means the book was read (confirmed migration rule).
    const statusKey = hasOwn(raw, "status") ? "status" : hasOwn(raw, "read") ? "read" : null;
    const rawStatus = statusKey ? raw[statusKey] : undefined;
    let status;
    if (STATUSES.includes(rawStatus)) {
        status = rawStatus;
    } else {
        status = isValidDateOnly(lastRead) ? "read" : "unread";
        if (rawStatus === undefined) issues.push({ field: "status", code: "status-inferred" });
        else reject(statusKey, rawStatus, "invalid-status");
    }
    if (statusKey === "status" && hasOwn(raw, "read")) {
        reject("read", raw.read, "legacy-field-superseded");
    }

    let rating = null;
    if (hasOwn(raw, "rating")) {
        const v = raw.rating;
        if (v === 0 || v === "") {
            // v1 stored 0 when the rating box was left empty.
            issues.push({ field: "rating", code: "legacy-empty-rating" });
        } else if (v !== null && v !== undefined) {
            const n = typeof v === "number" ? v
                : (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v)
                    : NaN;
            if (Number.isInteger(n) && n >= 1 && n <= 5) rating = n;
            else reject("rating", v, "invalid-rating");
        }
    }

    let favorite = false;
    if (hasOwn(raw, "favorite")) {
        const v = raw.favorite;
        if (v === true) favorite = true;
        else if (v !== false && v !== undefined) reject("favorite", v, "invalid-favorite");
    }

    const now = toTimestamp(ctx.now);
    const timestamp = (field) => {
        const v = raw[field];
        if (isValidTimestamp(v)) return v;
        if (hasOwn(raw, field) && v !== undefined) reject(field, v, "invalid-timestamp");
        return now;
    };
    const createdAt = timestamp("createdAt");
    const updatedAt = timestamp("updatedAt");

    // 3. Unknown fields are preserved, never dropped.
    for (const key of Object.keys(raw)) {
        if (HANDLED_KEYS.has(key)) continue;
        const k = safeKey(key);
        if (k !== key) issues.push({ field: key, code: "unsafe-key-renamed" });
        const value = clone(raw[key], k);
        if (hasOwn(extra, k)) addRejected(rejected, `extra.${k}`, value);
        else extra[k] = value;
        issues.push({ field: k, code: "unknown-field-preserved" });
    }

    const book = orderedBook(
        { id, title, author, series, genre, status, rating, lastRead, favorite, createdAt, updatedAt },
        extra,
        rejected
    );
    return { book, issues };
}

// ---- Strict validation ------------------------------------------------------

function parseRatingInput(v) {
    if (v === undefined || v === null || v === "") return { value: null };
    const n = typeof v === "number" ? v
        : (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v)
            : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= 5) return { value: n };
    return { error: "Rating must be a whole number from 1 to 5." };
}

/**
 * Strict validation for saves from the form.
 *
 * Create mode (no `existing`): every editable field is validated; title,
 * author and status are required.
 * Update mode (`existing` given): only the fields present in `input` are
 * validated, so e.g. favoriting an old unrated Read book still works. The
 * "Read books need a rating" rule applies whenever status or rating is part
 * of the change.
 *
 * @param {object} input
 * @param {object} options
 * @param {string} options.today  local "YYYY-MM-DD" (Last Read cannot be later)
 * @param {object} [options.existing]  the stored book, for update mode
 * @returns {{ valid: boolean, errors: Record<string, string>, value: object }}
 *   `value` holds the cleaned fields (trimmed text, numeric rating).
 */
export function validateBookInput(input, { today, existing = null } = {}) {
    if (!isValidDateOnly(today)) throw new TypeError("validateBookInput needs options.today (YYYY-MM-DD)");
    const errors = {};
    const value = {};
    if (!isPlainObject(input)) {
        return { valid: false, errors: { form: "Book details are missing." }, value };
    }

    const partial = existing !== null;
    const has = (key) => hasOwn(input, key);
    const check = (key) => !partial || has(key);

    for (const key of Object.keys(input)) {
        if (!EDITABLE_FIELDS.includes(key)) errors[key] = "This field can't be changed here.";
    }

    for (const field of ["title", "author", "series", "genre"]) {
        if (!check(field)) continue;
        const v = input[field];
        let t;
        if (v === undefined || v === null) t = "";
        else if (typeof v === "string") t = v.trim();
        else { errors[field] = `${FIELD_LABELS[field]} must be text.`; continue; }

        if (field === "title" && t === "") errors.title = "Please enter a title.";
        else if (field === "author" && t === "") errors.author = "Please enter an author.";
        else if (t.length > TEXT_LIMITS[field]) {
            errors[field] = `${FIELD_LABELS[field]} must be ${TEXT_LIMITS[field]} characters or fewer.`;
        } else value[field] = t;
    }

    if (check("status")) {
        if (STATUSES.includes(input.status)) value.status = input.status;
        else errors.status = "Choose Read or Unread.";
    }

    if (check("rating")) {
        const r = parseRatingInput(input.rating);
        if (r.error) errors.rating = r.error;
        else value.rating = r.value;
    }

    if (!partial || has("status") || has("rating")) {
        const status = hasOwn(value, "status") ? value.status : partial ? existing.status : undefined;
        const rating = hasOwn(value, "rating") ? value.rating : partial ? existing.rating : null;
        if (status === "read" && rating === null && !errors.rating && !errors.status) {
            errors.rating = "Please choose a rating from 1 to 5 stars for books you've read.";
        }
    }

    if (check("lastRead")) {
        const v = input.lastRead;
        if (v === undefined || v === null || v === "") value.lastRead = "";
        else if (!isValidDateOnly(v)) errors.lastRead = "Enter a valid date.";
        else if (compareDateOnly(v, today) > 0) errors.lastRead = "Last Read can't be in the future.";
        else value.lastRead = v;
    }

    if (check("favorite")) {
        const v = input.favorite;
        if (v === undefined) value.favorite = false;
        else if (typeof v === "boolean") value.favorite = v;
        else errors.favorite = "Favorite must be true or false.";
    }

    return { valid: Object.keys(errors).length === 0, errors, value };
}

function assertClock(ctx, name) {
    if (!ctx || !(ctx.now instanceof Date) || !Number.isFinite(ctx.now.getTime())) {
        throw new TypeError(`${name} needs ctx.now (a valid Date)`);
    }
}

/**
 * Creates a new book from form input.
 * @param {object} input
 * @param {object} ctx  { now: Date, generateId, isIdTaken?, today? }
 * @returns {{ ok: true, book: object } | { ok: false, errors: Record<string, string> }}
 */
export function createBook(input, ctx) {
    assertClock(ctx, "createBook");
    if (typeof ctx.generateId !== "function") throw new TypeError("createBook needs ctx.generateId");
    const today = ctx.today ?? todayDateOnly(ctx.now);
    const result = validateBookInput(input, { today });
    if (!result.valid) return { ok: false, errors: result.errors };

    const timestamp = toTimestamp(ctx.now);
    const book = orderedBook({
        id: ctx.generateId(ctx.isIdTaken ?? (() => false)),
        ...result.value,
        createdAt: timestamp,
        updatedAt: timestamp
    });
    return { ok: true, book };
}

/**
 * Applies changes to an existing (normalized) book. `id`, `createdAt`,
 * `extra` and `rejected` are never changed. `updatedAt` moves only if a
 * value actually changed.
 * @param {object} book
 * @param {object} changes  any subset of EDITABLE_FIELDS
 * @param {object} ctx  { now: Date, today? }
 * @returns {{ ok: true, book: object, changed: boolean } | { ok: false, errors: Record<string, string> }}
 */
export function updateBook(book, changes, ctx) {
    assertClock(ctx, "updateBook");
    if (!isPlainObject(book) || !isValidId(book.id)) throw new TypeError("updateBook needs a normalized book");
    const today = ctx.today ?? todayDateOnly(ctx.now);
    const result = validateBookInput(changes, { today, existing: book });
    if (!result.valid) return { ok: false, errors: result.errors };

    const changed = Object.keys(result.value).some((key) => result.value[key] !== book[key]);
    if (!changed) return { ok: true, book, changed: false };

    const fields = {};
    for (const key of BOOK_FIELDS) fields[key] = hasOwn(result.value, key) ? result.value[key] : book[key];
    fields.updatedAt = toTimestamp(ctx.now);
    return { ok: true, book: orderedBook(fields, book.extra, book.rejected), changed: true };
}

// ---- Display helpers --------------------------------------------------------

/** Title to show; old records may have an empty title. */
export function displayTitle(book) {
    return book.title || PLACEHOLDERS.title;
}

/** Author to show; old records may have an empty author. */
export function displayAuthor(book) {
    return book.author || PLACEHOLDERS.author;
}

/** An old Read book that has no valid rating yet (shown as "Not rated"). */
export function needsRating(book) {
    return book.status === "read" && book.rating === null;
}
