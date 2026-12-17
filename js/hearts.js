// Heart Jar rules (logic only; the jar's visuals arrive in Phase 6).
//
// Record shape:
//   { version: 1,
//     awarded:    { "<bookId>": "<ISO timestamp>" },  // one permanent heart each
//     ineligible: { "<bookId>": "<reason>" } }        // read before the jar existed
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

export const HEARTS_VERSION = 1;

export const INELIGIBLE_REASONS = Object.freeze({
    LEGACY_READ: "legacy-read",
    LEGACY_PREVIOUSLY_READ: "legacy-previously-read",
    IMPORTED_READ: "imported-read"
});

const REASON_PATTERN = /^[a-z0-9-]{1,64}$/;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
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
    if (raw.version !== HEARTS_VERSION) issues.push({ code: "unexpected-version", detail: String(raw.version) });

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
    section("ineligible", (v) => typeof v === "string" && REASON_PATTERN.test(v));

    // A heart that was earned always wins over an ineligibility mark.
    for (const id of Object.keys(record.ineligible)) {
        if (hasOwn(record.awarded, id)) {
            delete record.ineligible[id];
            issues.push({ code: "awarded-overrides-ineligible", detail: id });
        }
    }

    if (Array.isArray(raw.rejected)) rejected.unshift(...raw.rejected);
    if (rejected.length > 0) record.rejected = JSON.parse(JSON.stringify(rejected));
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
    const rejected = [...(left.rejected ?? []), ...(right.rejected ?? [])];
    if (rejected.length > 0) out.rejected = rejected;
    else delete out.rejected;
    return out;
}
