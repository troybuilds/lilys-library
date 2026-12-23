// Thin browser adapters. No app logic lives here, so the store can be tested
// in Node with fakes. `win` is passed in (defaults to the global window).

import { classifyStorageError } from "./storageSafe.js";
import { KEYS } from "./storageKeys.js";

/**
 * Gets window.localStorage. Just reading that property can throw (blocked
 * cookies, sandboxed frames), so it is wrapped.
 * @returns {{ok: true, storage: Storage} | {ok: false, error: string}}
 */
export function getBrowserStorage(win = globalThis) {
    try {
        const storage = win.localStorage;
        if (!storage) return { ok: false, error: "unavailable" };
        void storage.length;
        return { ok: true, storage };
    } catch (error) {
        const kind = classifyStorageError(error);
        return { ok: false, error: kind === "failed" ? "unavailable" : kind };
    }
}

/** The Web Locks API lock manager, or null where unsupported. */
export function getLockManager(win = globalThis) {
    try {
        const locks = win.navigator?.locks;
        return locks && typeof locks.request === "function" ? locks : null;
    } catch {
        return null;
    }
}

/**
 * Calls `onChange(key)` when ANOTHER tab changes the books or Heart Jar
 * (the browser does not fire `storage` events in the tab that wrote).
 * `key` is null when another tab cleared all storage.
 * @returns {() => void} unsubscribe
 */
export function onLibraryStorageChange(win, onChange) {
    const handler = (event) => {
        if (event.key === null || event.key === KEYS.BOOKS || event.key === KEYS.HEARTS) onChange(event.key);
    };
    win.addEventListener("storage", handler);
    return () => win.removeEventListener("storage", handler);
}

/** Saves `{ filename, mimeType, text }` (from backup.js) as a file download. */
export function triggerDownload(win, { filename, mimeType, text }) {
    const blob = new win.Blob([text], { type: `${mimeType};charset=utf-8` });
    const url = win.URL.createObjectURL(blob);
    const link = win.document.createElement("a");
    link.href = url;
    link.download = filename;
    link.rel = "noopener";
    link.style.display = "none";
    win.document.body.appendChild(link);
    link.click();
    link.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 0);
}
