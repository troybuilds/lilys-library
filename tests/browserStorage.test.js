import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { getBrowserStorage, getLockManager, onLibraryStorageChange, triggerDownload } from "../js/browserStorage.js";
import { KEYS } from "../js/storageKeys.js";
import { assertNoLegacyViolations, MemoryStorage, securityError } from "./support/memoryStorage.js";

describe("getBrowserStorage", () => {
    test("returns localStorage when it works", () => {
        const storage = new MemoryStorage();
        assert.deepEqual(getBrowserStorage({ localStorage: storage }), { ok: true, storage });
    });

    test("reading window.localStorage itself can throw (blocked cookies)", () => {
        const win = { get localStorage() { throw securityError(); } };
        assert.deepEqual(getBrowserStorage(win), { ok: false, error: "unavailable" });
    });

    test("missing storage is unavailable", () => {
        assert.deepEqual(getBrowserStorage({ localStorage: null }), { ok: false, error: "unavailable" });
    });
});

describe("getLockManager", () => {
    test("uses navigator.locks when present, otherwise null (lease fallback)", () => {
        const locks = { request() {} };
        assert.equal(getLockManager({ navigator: { locks } }), locks);
        assert.equal(getLockManager({ navigator: {} }), null);
        assert.equal(getLockManager({}), null);
    });
});

describe("onLibraryStorageChange", () => {
    test("reacts to our keys and to clear(), ignores others; can unsubscribe", () => {
        const listeners = new Set();
        const win = { addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) };
        const seen = [];
        const stop = onLibraryStorageChange(win, (key) => seen.push(key));
        for (const key of [KEYS.BOOKS, "scholartools.x", KEYS.HEARTS, KEYS.LEASE, null]) {
            for (const fn of listeners) fn({ key });
        }
        assert.deepEqual(seen, [KEYS.BOOKS, KEYS.HEARTS, null]);
        stop();
        assert.equal(listeners.size, 0);
    });
});

describe("triggerDownload", () => {
    test("creates a Blob link, clicks it, cleans up", () => {
        const events = [];
        const link = { style: {}, click: () => events.push("click"), remove: () => events.push("remove") };
        const win = {
            Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts.type; } },
            URL: { createObjectURL: (blob) => { events.push(`url:${blob.type}`); return "blob:1"; }, revokeObjectURL: (u) => events.push(`revoke:${u}`) },
            document: { createElement: () => link, body: { appendChild: () => events.push("append") } },
            setTimeout: (fn) => fn()
        };
        triggerDownload(win, { filename: "x.json", mimeType: "application/json", text: "{}" });
        assert.equal(link.download, "x.json");
        assert.equal(link.href, "blob:1");
        assert.deepEqual(events, ["url:application/json;charset=utf-8", "append", "click", "remove", "revoke:blob:1"]);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
