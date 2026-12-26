// The v1 search, unchanged in behavior: a case-insensitive "contains" match
// on title, author or series. An empty search shows every book. (Phase 4
// adds the enhanced search and filters.)
//
// Pure module.

const SEARCHED_FIELDS = Object.freeze(["title", "author", "series"]);

/** Search text as it is matched: trimmed and lower-cased. */
export function normalizeQuery(query) {
    return typeof query === "string" ? query.trim().toLowerCase() : "";
}

/**
 * @param {object[]} books  normalized v2 books (never mutated)
 * @param {string} query
 * @returns {object[]} the matching books, in library order
 */
export function searchBooks(books, query) {
    const text = normalizeQuery(query);
    if (text === "") return books.slice();
    return books.filter((book) =>
        SEARCHED_FIELDS.some((field) => typeof book[field] === "string" && book[field].toLowerCase().includes(text))
    );
}
