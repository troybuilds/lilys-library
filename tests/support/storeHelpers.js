// Helpers for store tests. Not a test file.
import assert from "node:assert/strict";
import { createStore } from "../../js/store.js";
import { createIdGenerator } from "../../js/ids.js";
import { FakeLockManager, tickingClock, instantSleep } from "./memoryStorage.js";

/** Deterministic IDs. Each simulated tab needs its own prefix, as real UUIDs would differ. */
export function counterIds(prefix) {
    let n = 0;
    return createIdGenerator({ crypto: { randomUUID: () => `${prefix}-${++n}` } });
}

/**
 * A store on the given storage. `locks: null` selects the localStorage lease
 * fallback; by default each store gets its own lock manager (pass a shared
 * FakeLockManager to simulate tabs of one browser).
 */
export function makeStore(storage, { tabId = "tab-a", locks, now, idPrefix, ...rest } = {}) {
    return createStore({
        storage,
        now: now ?? tickingClock(),
        generateId: counterIds(idPrefix ?? tabId),
        tabId,
        locks: locks === undefined ? new FakeLockManager() : locks,
        sleep: instantSleep,
        ...rest
    });
}

export function read(storage, key) {
    const raw = storage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
}

/** The v1 key must be byte-for-byte what it was, and never written or removed. */
export function assertLegacyUntouched(storage, originalRaw) {
    assert.deepEqual(storage.legacyViolations, []);
    assert.equal(storage.getItem("books"), originalRaw);
}

export const READ_BOOK = { title: "Piranesi", author: "Susanna Clarke", status: "read", rating: 5, lastRead: "2026-09-19" };
export const UNREAD_BOOK = { title: "Project Hail Mary", author: "Andy Weir", status: "unread" };
