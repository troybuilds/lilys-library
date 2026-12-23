// Low-level localStorage access that never throws on storage problems.
//
// Each result says what went wrong:
//   "unavailable"   storage cannot be used at all (blocked, sandboxed, missing)
//   "quota"         a real write did not fit
//   "verify-failed" the write did not throw, but reading it back gave
//                   something else (silent failure or another writer)
//   "failed"        any other error
//
// Writes are refused (by throwing, since it is a programming error) for the
// v1 `books` key and for keys outside the "lilysLibrary." namespace.

import { LEGACY_KEY, isOurKey } from "./storageKeys.js";

export function classifyStorageError(error) {
    if (!error || typeof error !== "object") return "failed";
    const { name, code } = error;
    if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014) {
        return "quota";
    }
    if (name === "SecurityError" || name === "InvalidAccessError" || code === 18) return "unavailable";
    return "failed";
}

function assertWritableKey(key) {
    if (key === LEGACY_KEY) throw new Error("Refusing to modify the original v1 `books` key");
    if (!isOurKey(key)) throw new Error(`Refusing to modify a key outside the lilysLibrary. namespace: ${key}`);
}

/** @returns {{ok: true, value: string | null} | {ok: false, error: string}} */
export function safeGet(storage, key) {
    if (!storage) return { ok: false, error: "unavailable" };
    try {
        return { ok: true, value: storage.getItem(key) };
    } catch (error) {
        return { ok: false, error: classifyStorageError(error) };
    }
}

/**
 * Writes and (by default) reads back to confirm.
 * @returns {{ok: true} | {ok: false, error: string, stage: "write" | "verify", found?: string | null}}
 *   `found` is what the read-back returned when it differed.
 */
export function safeSet(storage, key, value, { verify = true } = {}) {
    assertWritableKey(key);
    if (typeof value !== "string") throw new TypeError("safeSet stores strings only");
    if (!storage) return { ok: false, error: "unavailable", stage: "write" };
    try {
        storage.setItem(key, value);
    } catch (error) {
        return { ok: false, error: classifyStorageError(error), stage: "write" };
    }
    if (!verify) return { ok: true };
    let found;
    try {
        found = storage.getItem(key);
    } catch {
        return { ok: false, error: "verify-failed", stage: "verify" };
    }
    if (found !== value) return { ok: false, error: "verify-failed", stage: "verify", found };
    return { ok: true };
}

/** Removes a key and confirms it is gone. */
export function safeRemove(storage, key) {
    assertWritableKey(key);
    if (!storage) return { ok: false, error: "unavailable" };
    try {
        storage.removeItem(key);
        if (storage.getItem(key) !== null) return { ok: false, error: "verify-failed" };
        return { ok: true };
    } catch (error) {
        return { ok: false, error: classifyStorageError(error) };
    }
}

/** Our keys and their approximate sizes (characters), sorted by key. */
export function listOurKeys(storage) {
    if (!storage) return { ok: false, error: "unavailable" };
    try {
        const keys = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (!isOurKey(key)) continue;
            const value = storage.getItem(key);
            keys.push({ key, size: key.length + (value ?? "").length });
        }
        keys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return { ok: true, keys };
    } catch (error) {
        return { ok: false, error: classifyStorageError(error) };
    }
}

/**
 * Advisory only: writes and removes a tiny probe key. The result is used for
 * a warning, never to disable saving; real writes are always attempted and
 * judged on their own outcome.
 * @returns {"yes" | "quota" | "unavailable" | "failed"}
 */
export function probeWritable(storage, probeKey) {
    const written = safeSet(storage, probeKey, "1");
    if (!written.ok) {
        safeRemove(storage, probeKey);
        return written.error === "verify-failed" ? "failed" : written.error;
    }
    const removed = safeRemove(storage, probeKey);
    return removed.ok ? "yes" : removed.error;
}
