// What the app says: every store notice is covered (by the banner or a
// message), and every save error and recovery refusal has a message.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { noticeMessage, isBannerNotice, commitErrorMessage, refusalMessage } from "../js/text.js";

const storeSource = readFileSync(new URL("../js/store.js", import.meta.url), "utf8");
const noticeCodes = [...new Set([...storeSource.matchAll(/notice\("([a-z-]+)"/g)].map((m) => m[1]))].sort();

describe("store notices", () => {
    test("the store's notice list is what this test expects (update both together)", () => {
        assert.deepEqual(noticeCodes, [
            "damaged-data", "fresh-start", "hearts-damaged", "hearts-damaged-not-preserved", "hearts-not-saved",
            "hearts-rebuilt", "hearts-recovered", "incomplete-save", "journal-preserved", "legacy-backed-up",
            "legacy-backup-failed", "load-interrupted", "lock-unavailable", "memory-only", "migrated",
            "quarantine-failed", "reload-required", "repair-not-saved", "repair-pending", "repaired", "save-failed",
            "skipped-starter", "storage-full", "storage-may-be-full", "storage-write-blocked", "unfinished-save-discarded"
        ]);
    });

    test("every notice is explained: by the status banner or by a message (none is silently dropped)", () => {
        for (const code of noticeCodes) {
            const variants = code === "incomplete-save"
                ? [{ code, resolved: true, restored: ["a"] }, { code, resolved: false, pending: ["a"] }]
                : [{ code }];
            for (const notice of variants) {
                const message = noticeMessage(notice);
                assert.ok(isBannerNotice(notice) || (message && message.text.length > 0), `${JSON.stringify(notice)} is covered`);
                if (isBannerNotice(notice)) assert.equal(message, null, `${code}: not shown twice`);
            }
        }
    });

    test("an unfinished save that was recovered is reported with the restored count; an unresolved one goes to the banner", () => {
        assert.match(noticeMessage({ code: "incomplete-save", resolved: true, restored: ["a", "b"] }).text, /2 books were restored/);
        assert.match(noticeMessage({ code: "incomplete-save", resolved: true, restored: [] }).text, /completed/);
        assert.equal(isBannerNotice({ code: "incomplete-save", resolved: false }), true);
        assert.equal(isBannerNotice({ code: "incomplete-save", resolved: true }), false);
    });

    test("migration counts, singular and plural, and kept unrecognized entries", () => {
        assert.match(noticeMessage({ code: "migrated", books: 1, unrecognized: 0 }).text, /1 book was brought over\.$/);
        const text = noticeMessage({ code: "migrated", books: 17, unrecognized: 2 }).text;
        assert.match(text, /17 books were brought over/);
        assert.match(text, /2 saved entries couldn't be read as a book and were kept safely, not deleted/);
    });

    test("'storage may be full' offers a backup download", () => {
        assert.deepEqual(noticeMessage({ code: "storage-may-be-full" }).actions, [{ action: "download-backup", label: "Download a backup" }]);
    });

    test("an unknown (future) notice code shows nothing rather than something cryptic", () => {
        assert.equal(noticeMessage({ code: "something-new" }), null);
    });
});

describe("save (commit) errors", () => {
    const cases = [
        [{ error: "conflict", conflict: { code: "busy" } }, "ready", /another tab/],
        [{ error: "conflict", conflict: { code: "lock-unavailable" } }, "ready", /another tab/],
        [{ error: "conflict", conflict: { code: "lock-lost" } }, "ready", /latest version is shown/],
        [{ error: "conflict", conflict: { code: "changed-during-save" } }, "ready", /latest version is shown/],
        [{ error: "conflict", conflict: { code: "overlap-detected" } }, "read-only", /Reload/],
        [{ error: "conflict", conflict: { code: "changed-elsewhere" } }, "ready", /changed in another tab/],
        [{ error: "conflict", conflict: { code: "deleted-elsewhere" } }, "ready", /deleted in another tab/],
        [{ error: "quota" }, "ready", /storage is full/],
        [{ error: "unavailable" }, "unavailable", /stopped allowing saves/],
        [{ error: "verify-failed" }, "ready", /couldn't be saved/],
        [{ error: "failed" }, "ready", /couldn't be saved/],
        [{ error: "reload-required" }, "read-only", /reloaded/],
        [{ error: "read-only" }, "read-only", /can't be changed right now/],
        [{ error: "recovery" }, "recovery", /can't be changed right now/],
        [{ error: "newer-version" }, "newer-version", /can't be changed right now/],
        [{ error: "busy" }, "busy", /can't be changed right now/],
        [{ error: "quota", incomplete: true }, "read-only", /may not have been fully saved.*Nothing will be lost/],
        [{ error: "conflict", conflict: { code: "changed-during-save" }, incomplete: true }, "read-only", /Reload your library to finish it/]
    ];
    for (const [result, status, pattern] of cases) {
        test(`${JSON.stringify(result)} → ${pattern}`, () => {
            const message = commitErrorMessage({ ok: false, ...result }, status);
            assert.match(message.text, pattern);
            assert.ok(["info", "success", "warning", "error"].includes(message.tone));
        });
    }

    test("an edit refused because the book changed elsewhere offers to show the latest version", () => {
        const message = commitErrorMessage({ ok: false, error: "conflict", conflict: { code: "changed-elsewhere" } }, "ready");
        assert.deepEqual(message.actions, [{ action: "use-latest", label: "Show the latest version" }]);
        assert.match(message.text, /Your typing is still in the form/);
    });
});

describe("recovery refusals", () => {
    for (const error of [
        "no-legacy-data", "newer-version", "state-changed", "library-is-healthy", "not-in-recovery", "no-unfinished-save",
        "conflict", "damaged-copy-not-saved", "journal-copy-not-saved", "memory-session", "storage-is-available",
        "quota", "unavailable", "lock-unavailable", "failed", "confirmation-required"
    ]) {
        test(`"${error}" has a message that says nothing was changed or why`, () => {
            const message = refusalMessage({ ok: false, error });
            assert.ok(message.text.length > 10);
        });
    }

    test("copy refusals say nothing was changed", () => {
        assert.match(refusalMessage({ error: "damaged-copy-not-saved" }).text, /nothing was changed/);
        assert.match(refusalMessage({ error: "journal-copy-not-saved" }).text, /nothing was changed/);
    });
});
