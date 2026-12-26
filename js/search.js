// Search and status filter (Phase 4).
//
// Search: each word typed must appear somewhere in the book's title, author,
// series or genre (any field, in any order). Matching ignores letter case,
// accents and other marks ("Tolkien" finds "TOLKIÉN"), apostrophes ("dont"
// finds "Don't" and "Don’t"), and extra spaces. A missing or non-text field
// never matches and never fails. An empty search matches every book.
//
// Status filter: "all", "read" or "unread".
//
// Pure module: never mutates its input; results keep library order.

export const SEARCHED_FIELDS = Object.freeze(["title", "author", "series", "genre"]);

export const STATUS_FILTERS = Object.freeze(["all", "read", "unread"]);

// Letters that Unicode does not split into a base letter and a mark.
const FOLDED_LETTERS = Object.freeze({ "ø": "o", "ł": "l", "đ": "d", "ħ": "h", "ı": "i", "æ": "ae", "œ": "oe", "ß": "ss", "þ": "th" });
const FOLDED_PATTERN = new RegExp(`[${Object.keys(FOLDED_LETTERS).join("")}]`, "g");
const MARKS = /\p{M}+/gu;
const APOSTROPHES = /['‘’ʼ`´]/g;
const SPACES = /\s+/g;

/**
 * Text as it is compared: compatibility-normalized, without accents or
 * other marks, lower case, without apostrophes, single-spaced, trimmed.
 * Anything that is not a string becomes "".
 */
export function foldText(value) {
    if (typeof value !== "string") return "";
    return value
        .normalize("NFKD")
        .replace(MARKS, "")
        .toLowerCase()
        .replace(FOLDED_PATTERN, (letter) => FOLDED_LETTERS[letter])
        .replace(APOSTROPHES, "")
        .replace(SPACES, " ")
        .trim();
}

/** Search text as it is matched (kept for Phase 3 callers): folded text. */
export function normalizeQuery(query) {
    return foldText(query);
}

/** The separate words of a search, folded; [] for an empty search. */
export function searchTerms(query) {
    const text = foldText(query);
    return text === "" ? [] : text.split(" ");
}

/** A valid status filter ("all" for anything unrecognized). */
export function normalizeFilter(filter) {
    return STATUS_FILTERS.includes(filter) ? filter : "all";
}

// Books are replaced (never edited) when they change, so the folded text of
// a book object can be kept until that object is no longer used.
const foldedCache = new WeakMap();

function searchableText(book) {
    let text = foldedCache.get(book);
    if (text === undefined) {
        text = SEARCHED_FIELDS.map((field) => foldText(book[field])).filter((value) => value !== "");
        foldedCache.set(book, text);
    }
    return text;
}

const isBook = (book) => book !== null && typeof book === "object";

/** True when every search word appears in one of the book's searched fields. */
export function matchesSearch(book, terms) {
    if (terms.length === 0) return true;
    if (!isBook(book)) return false;
    const fields = searchableText(book);
    return terms.every((term) => fields.some((field) => field.includes(term)));
}

/** True when the book passes the status filter. */
export function matchesFilter(book, filter) {
    const chosen = normalizeFilter(filter);
    if (chosen === "all") return true;
    return isBook(book) && book.status === chosen;
}

/**
 * @param {object[]} books  normalized v2 books (never mutated)
 * @param {string} query
 * @returns {object[]} the matching books, in library order
 */
export function searchBooks(books, query) {
    return findBooks(books, { query });
}

/**
 * Search and status filter together.
 * @param {object[]} books
 * @param {{ query?: string, filter?: string }} criteria
 * @returns {object[]} the matching books, in library order
 */
export function findBooks(books, { query = "", filter = "all" } = {}) {
    if (!Array.isArray(books)) return [];
    const terms = searchTerms(query);
    return books.filter((book) => matchesFilter(book, filter) && matchesSearch(book, terms));
}
