// Calendar dates ("YYYY-MM-DD") and timestamps (ISO 8601 UTC).
//
// A Last Read date is a calendar day, not an instant. It is stored as text and
// never passed to `new Date("YYYY-MM-DD")`, which reads it as UTC midnight and
// shows the previous day in the Americas.
//
// Pure module: no DOM, no storage. The current time is always passed in.

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEGACY_DATE = /^\s*(\d{4})-(\d{1,2})-(\d{1,3})\s*$/;
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;

export function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year, month) {
    return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function isValidParts(year, month, day) {
    return Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR &&
        Number.isInteger(month) && month >= 1 && month <= 12 &&
        Number.isInteger(day) && day >= 1 && day <= daysInMonth(year, month);
}

function pad(n, width) {
    return String(n).padStart(width, "0");
}

function toDateOnly(year, month, day) {
    return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/**
 * Strictly parses a canonical "YYYY-MM-DD" string.
 * @returns {{year:number, month:number, day:number} | null}
 */
export function parseDateOnly(value) {
    if (typeof value !== "string") return null;
    const m = DATE_ONLY.exec(value);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return isValidParts(year, month, day) ? { year, month, day } : null;
}

export function isValidDateOnly(value) {
    return parseDateOnly(value) !== null;
}

/**
 * Repairs dates saved by older versions, such as "2026-05-9" or "2026-06-024"
 * (from the July 2026 starter list). Returns the canonical date, or null if
 * the value is not a real calendar date. Canonical dates are returned as-is.
 */
export function repairLegacyDate(value) {
    if (typeof value !== "string") return null;
    if (isValidDateOnly(value)) return value;
    const m = LEGACY_DATE.exec(value);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return isValidParts(year, month, day) ? toDateOnly(year, month, day) : null;
}

const formatters = new Map();

/**
 * Formats a "YYYY-MM-DD" date for display, e.g. "May 9, 2026".
 * The date is built AND formatted in UTC, so the result is identical in
 * every time zone and across daylight-saving changes.
 * @returns {string} the formatted date, or "" if the value is invalid.
 */
export function formatDateOnly(value, locale = "en-US") {
    const parts = parseDateOnly(value);
    if (!parts) return "";
    let formatter = formatters.get(locale);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat(locale, {
            year: "numeric",
            month: "long",
            day: "numeric",
            timeZone: "UTC"
        });
        formatters.set(locale, formatter);
    }
    return formatter.format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
}

function assertDate(now) {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
        throw new TypeError("Expected `now` to be a valid Date");
    }
}

/**
 * Today's calendar date in the LOCAL time zone of the runtime, from the given
 * clock reading. (Never `toISOString().slice(0, 10)`: that is the UTC date,
 * which is already tomorrow on US evenings.)
 */
export function todayDateOnly(now) {
    assertDate(now);
    return toDateOnly(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** Compares two valid "YYYY-MM-DD" strings: -1, 0 or 1. */
export function compareDateOnly(a, b) {
    if (!isValidDateOnly(a) || !isValidDateOnly(b)) {
        throw new TypeError("compareDateOnly expects two valid YYYY-MM-DD dates");
    }
    return a < b ? -1 : a > b ? 1 : 0;
}

/** An instant as ISO 8601 UTC with milliseconds, e.g. "2026-12-20T18:04:11.532Z". */
export function toTimestamp(now) {
    assertDate(now);
    return now.toISOString();
}

/** True only for the exact format produced by toTimestamp. */
export function isValidTimestamp(value) {
    if (typeof value !== "string") return false;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}
