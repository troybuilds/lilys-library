// Heart Jar rules (logic only; the jar's visuals arrive in Phase 6).
//
// Record shape:
//   { version: 1,
//     awarded:    { "<bookId>": "<ISO timestamp>" },  // one permanent heart each
//     ineligible: { "<bookId>": "<reason>" } }        // read before the jar existed
//
//   Optional: `tx` (journal of the last save that wrote this record, used by
//   the storage layer to detect an interrupted save), `rejected` (invalid
//   entries, kept), `extra` (unknown fields, kept).
//
// Rules enforced here:
//   - A book earns a heart the first time it is saved as Read.
//   - Each book ID earns at most one heart, ever. Re-reading earns nothing.
//   - Books already read when the jar was introduced are ineligible.
//   - Deleting a book never removes its heart (this record is separate from
//     the library and is keyed by IDs that are never reused).
//
// Pure module: every function returns a new record and never mutates input.

import { isValidId } from "./ids.js";
import { isValidDateOnly, isValidTimestamp, toTimestamp } from "./dates.js";
import { safeClone, safeKey } from "./book.js";

export const HEARTS_VERSION = 1;

export const INELIGIBLE_REASONS = Object.freeze({
    LEGACY_READ: "legacy-read",
    LEGACY_PREVIOUSLY_READ: "legacy-previously-read",
    IMPORTED_READ: "imported-read",
    HEARTS_REBUILT: "hearts-rebuilt",
    REPAIRED_ID: "repaired-id"
});

const REASON_PATTERN = /^[a-z0-9-]{1,64}$/;

const KNOWN_KEYS = new Set(["version", "awarded", "ineligible", "rejected", "extra", "tx"]);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function isValidIneligibleReason(value) {
    return typeof value === "string" && REASON_PATTERN.test(value);
}

/** A record written by a newer app version. Older code must not rewrite it. */
export function isNewerHeartsRecord(raw) {
    return isPlainObject(raw) && typeof raw.version === "number" && raw.version > HEARTS_VERSION;
}

// The save journal (see store.js):
//   { id, at, awarded: [bookId...],
//     books?: [{ book, created }],        books added or awarded in that save
//     heartIneligible?: { bookId: reason }, library marks added in that save
//     unrecognized?: [...] }              unrecognized entries added in that save
function isValidTx(tx) {
    return isPlainObject(tx) && isValidId(tx.id) && isValidTimestamp(tx.at) &&
        Array.isArray(tx.awarded) && tx.awarded.every(isValidId) &&
        (tx.books === undefined || (Array.isArray(tx.books) &&
            tx.books.every((entry) => isPlainObject(entry) && isPlainObject(entry.book) && typeof entry.created === "boolean"))) &&
        (tx.heartIneligible === undefined || (isPlainObject(tx.heartIneligible) &&
            Object.entries(tx.heartIneligible).every(([id, why]) => isValidId(id) && isValidIneligibleReason(why)))) &&
        (tx.unrecognized === undefined || Array.isArray(tx.unrecognized));
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Puts a value in `extra` without overwriting anything: a colliding key gets
 * "#2", "#3", ... An identical value already stored under the key (or one of
 * its suffixes) is not added again, so repeating a merge changes nothing.
 */
function keepExtra(extra, key, value) {
    const text = JSON.stringify(value);
    let k = key;
    for (let n = 2; hasOwn(extra, k); n++) {
        if (JSON.stringify(extra[k]) === text) return k;
        k = `${key}#${n}`;
    }
    extra[k] = value;
    return k;
}

export function createHeartsRecord() {
    return { version: HEARTS_VERSION, awarded: {}, ineligible: {} };
}

function copyRecord(record) {
    const out = {
        version: HEARTS_VERSION,
        awarded: { ...record.awarded },
        ineligible: { ...record.ineligible }
    };
    if (Array.isArray(record.rejected) && record.rejected.length > 0) out.rejected = [...record.rejected];
    if (record.tx) {
        out.tx = { ...record.tx, awarded: [...record.tx.awarded] };
        if (record.tx.books) out.tx.books = record.tx.books.map((entry) => ({ ...entry }));
        if (record.tx.heartIneligible) out.tx.heartIneligible = { ...record.tx.heartIneligible };
        if (record.tx.unrecognized) out.tx.unrecognized = [...record.tx.unrecognized];
    }
    if (record.extra && Object.keys(record.extra).length > 0) out.extra = { ...record.extra };
    return out;
}

/**
 * Why a book that existed BEFORE the Heart Jar can never earn a heart, or
 * null if it still can. Read books were finished already; Unread books with a
 * valid Last Read date were read before, so finishing them again is a reread.
 */
export function legacyIneligibilityReason(book) {
    if (book.status === "read") return INELIGIBLE_REASONS.LEGACY_READ;
    if (isValidDateOnly(book.lastRead)) return INELIGIBLE_REASONS.LEGACY_PREVIOUSLY_READ;
    return null;
}

/**
 * Marks book IDs as never able to earn a heart. IDs that already earned one
 * keep it; an existing ineligibility reason is kept.
 * @param {object} record
 * @param {Iterable<string> | Record<string, string>} ids  IDs (all with
 *   `reason`) or an object mapping ID -> reason
 * @param {string} [reason]
 */
export function markIneligible(record, ids, reason = INELIGIBLE_REASONS.LEGACY_READ) {
    const out = copyRecord(record);
    const entries = isPlainObject(ids) && !(Symbol.iterator in ids)
        ? Object.entries(ids)
        : Array.from(ids, (id) => [id, reason]);
    for (const [id, why] of entries) {
        if (!isValidId(id)) throw new TypeError(`markIneligible: invalid book ID ${JSON.stringify(id)}`);
        if (!REASON_PATTERN.test(why)) throw new TypeError(`markIneligible: invalid reason ${JSON.stringify(why)}`);
        if (hasOwn(out.awarded, id) || hasOwn(out.ineligible, id)) continue;
        out.ineligible[id] = why;
    }
    return out;
}

/**
 * Call after every create or update. Awards a heart only if the book is Read
 * and its ID has neither earned a heart nor been marked ineligible.
 * @returns {{ record: object, awarded: boolean, reason: string }}
 *   reason: "awarded" | "not-read" | "already-awarded" | "ineligible" | "invalid-id"
 */
export function maybeAwardHeart(record, book, now) {
    if (!book || book.status !== "read") return { record, awarded: false, reason: "not-read" };
    if (!isValidId(book.id)) return { record, awarded: false, reason: "invalid-id" };
    if (hasOwn(record.awarded, book.id)) return { record, awarded: false, reason: "already-awarded" };
    if (hasOwn(record.ineligible, book.id)) return { record, awarded: false, reason: "ineligible" };
    const out = copyRecord(record);
    out.awarded[book.id] = toTimestamp(now);
    return { record: out, awarded: true, reason: "awarded" };
}

export function heartCount(record) {
    return Object.keys(record.awarded).length;
}

export function hasEarnedHeart(record, bookId) {
    return hasOwn(record.awarded, bookId);
}

/**
 * Lenient load/import of a stored hearts record. Invalid entries are kept in
 * `rejected` (never silently dropped) and do not count.
 * @returns {{ record: object, issues: Array<{code: string, detail?: string}> }}
 */
export function normalizeHeartsRecord(raw) {
    const record = createHeartsRecord();
    const rejected = [];
    const issues = [];
    if (!isPlainObject(raw)) {
        if (raw !== undefined && raw !== null) {
            record.rejected = [{ section: "record", value: JSON.parse(JSON.stringify(raw)) }];
            issues.push({ code: "invalid-record" });
        }
        return { record, issues };
    }
    if (isNewerHeartsRecord(raw)) issues.push({ code: "newer-version", detail: String(raw.version) });
    else if (raw.version !== HEARTS_VERSION) issues.push({ code: "unexpected-version", detail: String(raw.version) });

    const section = (name, isValidValue) => {
        const src = raw[name];
        if (src === undefined) return;
        if (!isPlainObject(src)) {
            rejected.push({ section: name, value: src });
            issues.push({ code: "invalid-section", detail: name });
            return;
        }
        for (const key of Object.keys(src)) {
            if (isValidId(key) && isValidValue(src[key])) {
                record[name][key] = src[key];
            } else {
                rejected.push({ section: name, key, value: src[key] });
                issues.push({ code: "invalid-entry", detail: `${name}.${key}` });
            }
        }
    };
    section("awarded", isValidTimestamp);
    section("ineligible", isValidIneligibleReason);

    if (raw.tx !== undefined) {
        if (isValidTx(raw.tx)) {
            record.tx = { id: raw.tx.id, awarded: [...raw.tx.awarded], at: raw.tx.at };
            if (raw.tx.books) record.tx.books = safeClone(raw.tx.books, issues, "tx.books");
            if (raw.tx.heartIneligible) record.tx.heartIneligible = { ...raw.tx.heartIneligible };
            if (raw.tx.unrecognized) record.tx.unrecognized = safeClone(raw.tx.unrecognized, issues, "tx.unrecognized");
        } else {
            rejected.push({ section: "tx", value: raw.tx });
            issues.push({ code: "invalid-tx" });
        }
    }

    // Unknown fields (e.g. from a future version) are kept, never dropped.
    const extra = {};
    if (raw.extra !== undefined) {
        if (isPlainObject(raw.extra)) Object.assign(extra, safeClone(raw.extra, issues, "extra"));
        else {
            rejected.push({ section: "extra", value: raw.extra });
            issues.push({ code: "invalid-section", detail: "extra" });
        }
    }
    for (const key of Object.keys(raw)) {
        if (KNOWN_KEYS.has(key)) continue;
        const k = safeKey(key);
        if (hasOwn(extra, k)) rejected.push({ section: "extra", key, value: raw[key] });
        else extra[k] = safeClone(raw[key], issues, k);
        issues.push({ code: "unknown-field-preserved", detail: k });
    }
    // An unexpected (not newer) version value is kept, never replaced silently.
    if (raw.version !== undefined && raw.version !== HEARTS_VERSION && !isNewerHeartsRecord(raw)) {
        keepExtra(extra, "invalid:version", safeClone(raw.version, issues, "version"));
    }
    if (Object.keys(extra).length > 0) record.extra = extra;

    // A heart that was earned always wins over an ineligibility mark.
    for (const id of Object.keys(record.ineligible)) {
        if (hasOwn(record.awarded, id)) {
            delete record.ineligible[id];
            issues.push({ code: "awarded-overrides-ineligible", detail: id });
        }
    }

    // Earlier rejected entries are carried; a malformed `rejected` value is
    // itself kept as a rejected entry, never dropped.
    if (Array.isArray(raw.rejected)) rejected.unshift(...raw.rejected);
    else if (raw.rejected !== undefined) {
        rejected.unshift({ section: "rejected", value: raw.rejected });
        issues.push({ code: "invalid-section", detail: "rejected" });
    }
    if (rejected.length > 0) record.rejected = safeClone(rejected, issues, "rejected");
    return { record, issues };
}

/**
 * Combines two records (e.g. the current one and one from an imported
 * backup) without double-counting: the union of hearts, keeping the earliest
 * award time; an earned heart beats an ineligibility mark.
 */
export function mergeHeartRecords(a, b) {
    const left = normalizeHeartsRecord(a).record;
    const right = normalizeHeartsRecord(b).record;
    const out = copyRecord(left);
    for (const [id, at] of Object.entries(right.awarded)) {
        if (!hasOwn(out.awarded, id) || at < out.awarded[id]) out.awarded[id] = at;
    }
    for (const [id, why] of Object.entries(right.ineligible)) {
        if (!hasOwn(out.ineligible, id)) out.ineligible[id] = why;
    }
    for (const id of Object.keys(out.ineligible)) {
        if (hasOwn(out.awarded, id)) delete out.ineligible[id];
    }
    for (const [key, value] of Object.entries(right.extra ?? {})) {
        out.extra ??= {};
        keepExtra(out.extra, key, value); // a colliding value is kept under "#2", never dropped
    }
    const rejected = [...(left.rejected ?? []), ...(right.rejected ?? [])];
    if (rejected.length > 0) out.rejected = rejected;
    else delete out.rejected;
    return out;
}
