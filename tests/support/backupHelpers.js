// Realistic backups for the Phase 5 tests, made by the real store: a library
// migrated from v1 (so it has Heart Jar ineligibility marks and an unknown
// field kept in `extra`), plus books added in v2 (one earned a heart).
import { MemoryStorage, FakeLockManager } from "./memoryStorage.js";
import { makeStore } from "./storeHelpers.js";
import { addBook, setFavorite } from "../../js/library.js";

export const LEGACY_RAW = JSON.stringify([
    { title: "Old Favourite", author: "Jane Austen", read: "read", lastRead: "2025-03-01", rating: 4, notes: "first edition" }
]);

export const DUNE = { title: "Dune", author: "Frank Herbert", series: "Dune Chronicles", genre: "Science Fiction", status: "read", rating: 5, lastRead: "2026-10-31" };
export const HOBBIT = { title: "The Hobbit", author: "J.R.R. Tolkien", series: "Middle-earth", genre: "Fantasy", status: "unread" };

/**
 * A loaded store with three books (one migrated, two added; Dune earned a
 * heart and is a favorite).
 */
export async function sourceLibrary({ tabId = "src", storage, locks = new FakeLockManager() } = {}) {
    const store = makeStore(storage ?? new MemoryStorage({ data: { books: LEGACY_RAW } }), { tabId, locks });
    await store.load();
    const dune = await store.commit(addBook(DUNE));
    await store.commit(addBook(HOBBIT));
    await store.commit(setFavorite(dune.bookId, true));
    return { store, duneId: dune.bookId };
}

/** The export file (and its parsed JSON) of sourceLibrary(). */
export async function exportedBackup() {
    const { store, duneId } = await sourceLibrary();
    const file = store.exportFile();
    return { file, text: file.text, data: JSON.parse(file.text), source: store, duneId };
}

/** The backup's JSON, changed by `edit(data)`, as text. */
export function edited(data, edit) {
    const copy = JSON.parse(JSON.stringify(data));
    edit(copy);
    return JSON.stringify(copy);
}
