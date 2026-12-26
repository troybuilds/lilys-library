import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    createHeartsRecord,
    markIneligible,
    maybeAwardHeart,
    heartCount,
    hasEarnedHeart,
    mergeHeartRecords,
    normalizeHeartsRecord,
    legacyIneligibilityReason,
    isNewerHeartsRecord
} from "../js/hearts.js";
import { createBook, updateBook } from "../js/book.js";
import { migrateLegacy } from "../js/legacy.js";
import { TODAY, ctx, fixture, frozenCopy } from "./helpers.js";

const T1 = new Date("2026-12-21T10:00:00.000Z");
const T2 = new Date("2026-12-22T10:00:00.000Z");
const mixed = fixture("mixed-history.json").data;

const readBook = (id) => ({ id, status: "read" });
const unreadBook = (id) => ({ id, status: "unread" });

describe("basic rules", () => {
    test("a new record has zero hearts", () => {
        assert.deepEqual(createHeartsRecord(), { version: 1, awarded: {}, ineligible: {} });
        assert.equal(heartCount(createHeartsRecord()), 0);
    });

    test("a Read book earns exactly one heart", () => {
        const r = maybeAwardHeart(createHeartsRecord(), readBook("b1"), T1);
        assert.equal(r.awarded, true);
        assert.equal(heartCount(r.record), 1);
        assert.equal(r.record.awarded.b1, T1.toISOString());
    });

    test("an Unread book earns nothing", () => {
        const r = maybeAwardHeart(createHeartsRecord(), unreadBook("b1"), T1);
        assert.deepEqual([r.awarded, r.reason, heartCount(r.record)], [false, "not-read", 0]);
    });

    test("duplicate award attempts (double click, reload, re-save) are ignored", () => {
        let record = createHeartsRecord();
        for (let i = 0; i < 5; i++) record = maybeAwardHeart(record, readBook("b1"), T1).record;
        assert.equal(heartCount(record), 1);
        const again = maybeAwardHeart(record, readBook("b1"), T2);
        assert.equal(again.reason, "already-awarded");
        assert.equal(again.record, record, "unchanged record is returned as-is");
        assert.equal(record.awarded.b1, T1.toISOString(), "the original award time is kept");
    });

    test("reread: Read -> Unread -> Read gives one heart in total", () => {
        let record = maybeAwardHeart(createHeartsRecord(), readBook("b1"), T1).record;
        record = maybeAwardHeart(record, unreadBook("b1"), T2).record;
        record = maybeAwardHeart(record, readBook("b1"), T2).record;
        assert.equal(heartCount(record), 1);
    });

    test("deleting a book never removes its heart (record is independent of the library)", () => {
        let record = maybeAwardHeart(createHeartsRecord(), readBook("b1"), T1).record;
        record = maybeAwardHeart(record, readBook("b2"), T1).record;
        const libraryAfterDelete = [readBook("b2")];
        assert.equal(libraryAfterDelete.length, 1);
        assert.equal(heartCount(record), 2);
        assert.equal(hasEarnedHeart(record, "b1"), true);
    });

    test("invalid IDs never earn", () => {
        for (const id of ["__proto__", "", "bad id", undefined]) {
            assert.equal(maybeAwardHeart(createHeartsRecord(), readBook(id), T1).reason, "invalid-id");
        }
    });

    test("IDs that look like Object.prototype members work correctly", () => {
        const r = maybeAwardHeart(createHeartsRecord(), readBook("toString"), T1);
        assert.equal(r.awarded, true, "not mistaken for already-awarded");
        assert.equal(heartCount(r.record), 1);
        assert.equal(maybeAwardHeart(r.record, readBook("hasOwnProperty"), T1).awarded, true);
    });

    test("never mutates the record passed in", () => {
        const record = frozenCopy(createHeartsRecord());
        maybeAwardHeart(record, readBook("b1"), T1);
        markIneligible(record, ["b2"]);
        assert.deepEqual(record, createHeartsRecord());
    });
});

describe("ineligibility (no retroactive hearts)", () => {
    test("legacyIneligibilityReason", () => {
        assert.equal(legacyIneligibilityReason({ status: "read", lastRead: "" }), "legacy-read");
        assert.equal(legacyIneligibilityReason({ status: "unread", lastRead: "2026-01-02" }), "legacy-previously-read");
        assert.equal(legacyIneligibilityReason({ status: "unread", lastRead: "" }), null);
    });

    test("ineligible books never earn, even when marked Read again", () => {
        const record = markIneligible(createHeartsRecord(), ["old1"]);
        const r = maybeAwardHeart(record, readBook("old1"), T1);
        assert.deepEqual([r.awarded, r.reason, heartCount(r.record)], [false, "ineligible", 0]);
    });

    test("markIneligible never takes away an earned heart and keeps the first reason", () => {
        let record = maybeAwardHeart(createHeartsRecord(), readBook("b1"), T1).record;
        record = markIneligible(record, { b1: "legacy-read", b2: "legacy-previously-read" });
        record = markIneligible(record, ["b2"], "imported-read");
        assert.equal(heartCount(record), 1);
        assert.deepEqual(record.ineligible, { b2: "legacy-previously-read" });
    });

    test("markIneligible rejects invalid IDs and reasons", () => {
        assert.throws(() => markIneligible(createHeartsRecord(), ["__proto__"]), TypeError);
        assert.throws(() => markIneligible(createHeartsRecord(), ["ok"], "Bad Reason!"), TypeError);
    });
});

describe("end-to-end with real migrated history", () => {
    test("old Read books are ineligible; old never-read books and new books can earn", () => {
        const migration = migrateLegacy(JSON.stringify(mixed), ctx());
        let { hearts } = migration;
        const byTitle = Object.fromEntries(migration.library.books.map((b) => [b.title, b]));

        // Re-saving an already-Read legacy book: nothing.
        hearts = maybeAwardHeart(hearts, byTitle["Piranesi"], T1).record;
        // Legacy Unread book that was never dated, now finished: one heart.
        const finished = updateBook(byTitle["Holes"], { status: "read", rating: 4 }, { now: T1, today: TODAY });
        assert.equal(finished.ok, true);
        hearts = maybeAwardHeart(hearts, finished.book, T1).record;
        // A new book created as Read: one heart.
        const created = createBook({ title: "New", author: "A", status: "read", rating: 5 }, { now: T1, today: TODAY, generateId: () => "new-book" });
        hearts = maybeAwardHeart(hearts, created.book, T1).record;
        // A new book created as Unread: nothing yet.
        const later = createBook({ title: "Later", author: "A", status: "unread" }, { now: T1, today: TODAY, generateId: () => "later-book" });
        hearts = maybeAwardHeart(hearts, later.book, T1).record;

        assert.equal(heartCount(hearts), 2);
        assert.equal(hasEarnedHeart(hearts, byTitle["Holes"].id), true);
        assert.equal(hasEarnedHeart(hearts, "new-book"), true);
        assert.equal(hasEarnedHeart(hearts, byTitle["Piranesi"].id), false);
    });
});

describe("normalizeHeartsRecord / mergeHeartRecords (import-compatible)", () => {
    const iso = (d) => d.toISOString();

    test("merge is a union without double counting; earliest award time wins", () => {
        const a = { version: 1, awarded: { b1: iso(T2), b2: iso(T1) }, ineligible: { old: "legacy-read" } };
        const b = { version: 1, awarded: { b1: iso(T1), b3: iso(T2) }, ineligible: { old2: "legacy-read" } };
        const merged = mergeHeartRecords(a, b);
        assert.equal(heartCount(merged), 3);
        assert.deepEqual(merged.awarded, { b1: iso(T1), b2: iso(T1), b3: iso(T2) });
        assert.deepEqual(merged.ineligible, { old: "legacy-read", old2: "legacy-read" });
    });

    test("merging a record with itself, or importing the same backup twice, changes nothing", () => {
        const a = { version: 1, awarded: { b1: iso(T1) }, ineligible: { old: "legacy-read" } };
        assert.deepEqual(mergeHeartRecords(a, a), a);
        assert.deepEqual(mergeHeartRecords(mergeHeartRecords(a, a), a), a);
    });

    test("an earned heart beats an ineligibility mark from the other record", () => {
        const merged = mergeHeartRecords(
            { version: 1, awarded: { b1: iso(T1) }, ineligible: {} },
            { version: 1, awarded: {}, ineligible: { b1: "imported-read" } }
        );
        assert.equal(heartCount(merged), 1);
        assert.deepEqual(merged.ineligible, {});
    });

    test("invalid entries are kept in `rejected`, never counted, never dropped", () => {
        const raw = JSON.parse('{"version":1,"awarded":{"b1":"2026-12-21T10:00:00.000Z","bad id":"2026-12-21T10:00:00.000Z","b2":"yesterday","__proto__":"2026-12-21T10:00:00.000Z"},"ineligible":{"b3":42}}');
        const { record, issues } = normalizeHeartsRecord(raw);
        assert.equal(heartCount(record), 1);
        assert.equal(record.rejected.length, 4);
        assert.equal(issues.filter((i) => i.code === "invalid-entry").length, 4);
        assert.equal(({}).polluted, undefined);
        assert.equal(Object.getPrototypeOf(record.awarded), Object.prototype);
    });

    test("missing or corrupt records load as empty without throwing", () => {
        assert.deepEqual(normalizeHeartsRecord(undefined).record, createHeartsRecord());
        assert.deepEqual(normalizeHeartsRecord(null).record, createHeartsRecord());
        const { record } = normalizeHeartsRecord("garbage");
        assert.equal(heartCount(record), 0);
        assert.deepEqual(record.rejected, [{ section: "record", value: "garbage" }]);
    });

    test("merge does not mutate either input", () => {
        const a = frozenCopy({ version: 1, awarded: { b1: iso(T1) }, ineligible: {} });
        const b = frozenCopy({ version: 1, awarded: { b2: iso(T2) }, ineligible: { b1: "legacy-read" } });
        mergeHeartRecords(a, b);
        assert.deepEqual(Object.keys(a.awarded), ["b1"]);
        assert.deepEqual(b.ineligible, { b1: "legacy-read" });
    });
});

describe("Phase 2 compatibility (D9)", () => {
    test("unknown top-level fields are preserved in `extra`, not dropped", () => {
        const raw = JSON.parse('{"version":1,"awarded":{},"ineligible":{},"sparkle":{"on":true},"__proto__":{"polluted":true}}');
        const { record, issues } = normalizeHeartsRecord(raw);
        assert.deepEqual(record.extra, { sparkle: { on: true }, "unsafeKey:__proto__": { polluted: true } });
        assert.equal(({}).polluted, undefined);
        assert.ok(issues.some((i) => i.code === "unknown-field-preserved"));
        assert.deepEqual(normalizeHeartsRecord(record).record, record, "idempotent");
    });

    test("a newer version is detected so older code never rewrites it", () => {
        assert.equal(isNewerHeartsRecord({ version: 2 }), true);
        assert.equal(isNewerHeartsRecord({ version: 1 }), false);
        assert.equal(isNewerHeartsRecord("x"), false);
        assert.ok(normalizeHeartsRecord({ version: 2, awarded: {} }).issues.some((i) => i.code === "newer-version"));
    });

    test("the save journal `tx` is kept when valid, rejected (kept) when not", () => {
        const tx = { id: "t1", awarded: ["b1"], at: "2026-12-21T10:00:00.000Z", books: [{ book: { id: "b1" }, created: true }] };
        assert.deepEqual(normalizeHeartsRecord({ version: 1, awarded: {}, ineligible: {}, tx }).record.tx, tx);
        const bad = normalizeHeartsRecord({ version: 1, awarded: {}, ineligible: {}, tx: { id: "bad id" } });
        assert.equal(bad.record.tx, undefined);
        assert.deepEqual(bad.record.rejected, [{ section: "tx", value: { id: "bad id" } }]);
    });

    test("awarding and marking keep `tx` and `extra`; merge keeps both sides' extra", () => {
        const base = { version: 1, awarded: {}, ineligible: {}, extra: { a: 1 }, tx: { id: "t1", awarded: [], at: "2026-12-21T10:00:00.000Z" } };
        const awarded = maybeAwardHeart(base, readBook("b1"), T1).record;
        assert.deepEqual(awarded.extra, { a: 1 });
        assert.equal(awarded.tx.id, "t1");
        const merged = mergeHeartRecords(base, { version: 1, awarded: {}, ineligible: {}, extra: { a: 2, b: 3 } });
        // Review fix F7: a colliding value is kept under "#2", never dropped.
        assert.deepEqual(merged.extra, { a: 1, b: 3, "a#2": 2 });
    });
});

describe("Phase 2 review fixes: data preservation and the extended journal", () => {
    test("a malformed `rejected` value is kept as a rejected entry, never dropped", () => {
        for (const bad of ["oops", { a: 1 }, 7, true]) {
            const { record, issues } = normalizeHeartsRecord({ version: 1, awarded: {}, ineligible: {}, rejected: bad });
            assert.deepEqual(record.rejected, [{ section: "rejected", value: bad }], JSON.stringify(bad));
            assert.ok(issues.some((i) => i.code === "invalid-section" && i.detail === "rejected"));
            assert.deepEqual(normalizeHeartsRecord(record).record, record, "idempotent");
        }
    });

    test("a malformed `rejected` value is kept alongside newly rejected entries", () => {
        const { record } = normalizeHeartsRecord({ version: 1, awarded: { "bad id": "x" }, ineligible: {}, rejected: "oops" });
        assert.deepEqual(record.rejected, [
            { section: "rejected", value: "oops" },
            { section: "awarded", key: "bad id", value: "x" }
        ]);
    });

    test("the journal keeps library marks and unrecognized entries; invalid ones reject the whole entry", () => {
        const tx = {
            id: "t1", awarded: [], at: "2026-12-20T18:00:00.000Z",
            books: [{ book: { id: "b1", title: "T" }, created: true }],
            heartIneligible: { b1: "imported-read" },
            unrecognized: [42, "x"]
        };
        const { record } = normalizeHeartsRecord({ version: 1, awarded: {}, ineligible: {}, tx });
        assert.deepEqual(record.tx, tx);
        assert.deepEqual(markIneligible(record, []).tx, tx, "carried by every copy");
        const bad = normalizeHeartsRecord({ version: 1, awarded: {}, ineligible: {}, tx: { ...tx, heartIneligible: { b1: "Bad Reason" } } }).record;
        assert.equal(bad.tx, undefined);
        assert.equal(bad.rejected[0].section, "tx", "kept, not dropped");
    });
});

describe("Audit 2 fix F7: merges and unexpected versions never drop values", () => {
    const rec = (extra) => ({ version: 1, awarded: {}, ineligible: {}, extra });

    test("a colliding `extra` value from the other record is kept under #2", () => {
        assert.deepEqual(mergeHeartRecords(rec({ a: 1 }), rec({ a: 2 })).extra, { a: 1, "a#2": 2 });
    });

    test("identical values are not duplicated, and repeating a merge changes nothing", () => {
        assert.deepEqual(mergeHeartRecords(rec({ a: 1 }), rec({ a: 1 })).extra, { a: 1 });
        const once = mergeHeartRecords(rec({ a: 1 }), rec({ a: 2 }));
        assert.deepEqual(mergeHeartRecords(once, rec({ a: 2 })).extra, { a: 1, "a#2": 2 });
    });

    for (const version of ["2", "abc", 0, 0.5, null, { v: 1 }]) {
        test(`an unexpected version ${JSON.stringify(version)} is kept in extra`, () => {
            const { record, issues } = normalizeHeartsRecord({ version, awarded: {}, ineligible: {} });
            assert.equal(record.version, 1);
            assert.deepEqual(record.extra, { "invalid:version": version });
            assert.ok(issues.some((i) => i.code === "unexpected-version"));
            assert.deepEqual(normalizeHeartsRecord(record).record, record, "idempotent");
        });
    }

    test("a missing version adds nothing; a newer numeric version is still detected, not 'kept'", () => {
        assert.equal(normalizeHeartsRecord({ awarded: {}, ineligible: {} }).record.extra, undefined);
        assert.equal(isNewerHeartsRecord({ version: 2 }), true);
        assert.equal(normalizeHeartsRecord({ version: 2, awarded: {}, ineligible: {} }).record.extra, undefined);
    });
});
