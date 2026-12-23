import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import {
    classifyStorageError,
    safeGet,
    safeSet,
    safeRemove,
    listOurKeys,
    probeWritable
} from "../js/storageSafe.js";
import { isDeletableBackupKey, isBackupKey, isOurKey, KEYS } from "../js/storageKeys.js";
import { assertNoLegacyViolations, MemoryStorage, quotaError, securityError } from "./support/memoryStorage.js";

describe("classifyStorageError", () => {
    test("quota errors across browsers", () => {
        assert.equal(classifyStorageError(quotaError()), "quota");
        assert.equal(classifyStorageError({ name: "NS_ERROR_DOM_QUOTA_REACHED" }), "quota");
        assert.equal(classifyStorageError({ name: "Error", code: 22 }), "quota");
        assert.equal(classifyStorageError({ name: "Error", code: 1014 }), "quota");
    });

    test("access failures are distinct from quota failures", () => {
        assert.equal(classifyStorageError(securityError()), "unavailable");
        assert.equal(classifyStorageError({ name: "InvalidAccessError" }), "unavailable");
    });

    test("everything else is a generic failure", () => {
        assert.equal(classifyStorageError(new Error("boom")), "failed");
        assert.equal(classifyStorageError(new TypeError("bug")), "failed");
        assert.equal(classifyStorageError(null), "failed");
    });
});

describe("safeGet / safeSet / safeRemove", () => {
    test("no storage at all is 'unavailable'", () => {
        assert.deepEqual(safeGet(null, KEYS.BOOKS), { ok: false, error: "unavailable" });
        assert.equal(safeSet(null, KEYS.BOOKS, "x").error, "unavailable");
    });

    test("a read that throws SecurityError is 'unavailable'", () => {
        const storage = new MemoryStorage({ onGet: () => securityError() });
        assert.deepEqual(safeGet(storage, KEYS.BOOKS), { ok: false, error: "unavailable" });
    });

    test("writes and verifies", () => {
        const storage = new MemoryStorage();
        assert.deepEqual(safeSet(storage, KEYS.BOOKS, "data"), { ok: true });
        assert.equal(storage.getItem(KEYS.BOOKS), "data");
    });

    test("REFUSES to write or remove the v1 `books` key", () => {
        const storage = new MemoryStorage({ data: { books: "[]" } });
        assert.throws(() => safeSet(storage, "books", "[]"), /original v1 `books` key/);
        assert.throws(() => safeRemove(storage, "books"), /original v1 `books` key/);
        assert.deepEqual(storage.legacyViolations, [], "refused before reaching storage");
        assert.equal(storage.getItem("books"), "[]");
    });

    test("refuses keys outside the lilysLibrary. namespace", () => {
        const storage = new MemoryStorage();
        assert.throws(() => safeSet(storage, "scholartools.settings", "x"), /namespace/);
        assert.throws(() => safeRemove(storage, "other"), /namespace/);
    });

    test("a real write that does not fit is 'quota' at the write stage", () => {
        const storage = new MemoryStorage({ quota: 10 });
        assert.deepEqual(safeSet(storage, KEYS.BOOKS, "x".repeat(50)), { ok: false, error: "quota", stage: "write" });
    });

    test("a silently ignored write fails read-back verification", () => {
        const storage = new MemoryStorage({ onSet: () => "noop" });
        assert.deepEqual(safeSet(storage, KEYS.BOOKS, "new"), { ok: false, error: "verify-failed", stage: "verify", found: null });
    });

    test("a different value on read-back is reported with what was found", () => {
        const storage = new MemoryStorage({ onSet: () => ({ store: "someone else" }) });
        const r = safeSet(storage, KEYS.BOOKS, "mine");
        assert.equal(r.error, "verify-failed");
        assert.equal(r.found, "someone else");
    });

    test("a read-back that throws is a verification failure", () => {
        let armed = false;
        const storage = new MemoryStorage({ onGet: () => (armed ? new Error("read failed") : undefined), onSet: () => { armed = true; } });
        assert.equal(safeSet(storage, KEYS.BOOKS, "x").error, "verify-failed");
    });

    test("safeRemove confirms removal", () => {
        const storage = new MemoryStorage({ data: { [KEYS.LEASE]: "x" } });
        assert.deepEqual(safeRemove(storage, KEYS.LEASE), { ok: true });
        assert.equal(storage.getItem(KEYS.LEASE), null);
    });
});

describe("listOurKeys / probeWritable", () => {
    test("lists only our keys, sorted, with sizes", () => {
        const storage = new MemoryStorage({ data: { books: "[]", "scholartools.x": "y", [KEYS.HEARTS]: "ab", [KEYS.BOOKS]: "abc" } });
        const { keys } = listOurKeys(storage);
        assert.deepEqual(keys.map((k) => k.key), [KEYS.BOOKS, KEYS.HEARTS]);
        assert.equal(keys[0].size, KEYS.BOOKS.length + 3);
    });

    test("the probe distinguishes quota from access failures", () => {
        assert.equal(probeWritable(new MemoryStorage(), "lilysLibrary.probe.t"), "yes");
        assert.equal(probeWritable(new MemoryStorage({ quota: 5 }), "lilysLibrary.probe.t"), "quota");
        assert.equal(probeWritable(new MemoryStorage({ onSet: () => securityError() }), "lilysLibrary.probe.t"), "unavailable");
    });

    test("the probe leaves nothing behind", () => {
        const storage = new MemoryStorage();
        probeWritable(storage, "lilysLibrary.probe.t");
        assert.equal(storage.length, 0);
    });
});

describe("storageKeys", () => {
    test("protected keys are never deletable", () => {
        for (const key of ["books", KEYS.BOOKS, KEYS.HEARTS, KEYS.LEGACY_BACKUP, KEYS.LEASE, "other"]) {
            assert.equal(isDeletableBackupKey(key), false, key);
        }
        assert.equal(isDeletableBackupKey("lilysLibrary.backup.legacy.2026-12-20T18:00:00.000Z.abc"), true);
        assert.equal(isDeletableBackupKey("lilysLibrary.corrupt.books.2026-12-20T18:00:00.000Z.abc"), true);
        assert.equal(isBackupKey(KEYS.LEGACY_BACKUP), true);
        assert.equal(isOurKey("books"), false);
    });
});

after(() => {
    // Every fake storage in this file: the v1 `books` key was never written or removed.
    assertNoLegacyViolations();
});
