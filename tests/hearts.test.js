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
    legacyIneligibilityReason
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
