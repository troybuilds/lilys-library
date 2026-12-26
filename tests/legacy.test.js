import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    STARTER_VARIANTS,
    matchUntouchedStarter,
    detectSourceShape,
    normalizeLibrary,
    migrateLegacy
} from "../js/legacy.js";
import { heartCount } from "../js/hearts.js";
import { isValidId } from "../js/ids.js";
import { NOW, NOW_ISO, ctx, fixture, frozenCopy } from "./helpers.js";

const starters = fixture("starters.json").variants;
const touched = fixture("starters-touched.json").cases;
const mixed = fixture("mixed-history.json").data;
const edge = fixture("edge-cases.json");

describe("STARTER_VARIANTS", () => {
    test("match the lists produced by running the historical code (git)", () => {
        assert.deepEqual(Object.keys(STARTER_VARIANTS), ["A", "B", "C", "D"]);
        for (const variant of ["A", "B", "C", "D"]) {
            assert.deepEqual(STARTER_VARIANTS[variant], starters[variant].data, variant);
        }
    });

    test("cover every commit that had localStorage", () => {
        const commits = Object.values(starters).flatMap((v) => v.usedByCommits);
        assert.deepEqual(commits.sort(), ["0e364ab", "100843b", "436bfac", "48eba4b", "4d3d9b5", "58cac69",
            "58f5194", "82c469d", "8a06256", "c94c9ab", "d84d3f8", "f5cb1d8"]);
    });

    test("are frozen", () => {
        assert.equal(Object.isFrozen(STARTER_VARIANTS.D[0]), true);
    });
});

describe("matchUntouchedStarter", () => {
    test("recognizes each untouched variant as actually saved by a no-op", () => {
        for (const variant of ["A", "B", "C", "D"]) {
            assert.equal(matchUntouchedStarter(starters[variant].data), variant);
        }
    });

    test("field order inside a book does not matter", () => {
        const reordered = starters.D.data.map((b) => Object.fromEntries(Object.entries(b).reverse()));
        assert.equal(matchUntouchedStarter(reordered), "D");
    });

    test("any single modification means it is Lily's data", () => {
        for (const c of touched) assert.equal(matchUntouchedStarter(c.data), null, `${c.variant}: ${c.action}`);
    });

    test("tiny differences also count as modifications", () => {
        const base = starters.C.data;
        const variants = [
            base.slice().reverse(),                                       // order
            base.map((b, i) => (i === 0 ? { ...b, rating: "5" } : b)),     // type
            base.map((b, i) => (i === 1 ? { ...b, note: "x" } : b)),       // extra field
            base.map((b, i) => (i === 2 ? { ...b, title: b.title + " " } : b)), // whitespace
            base.map((b, i) => { if (i !== 3) return b; const { favorite, ...rest } = b; return rest; }), // missing field
            [...base, ...base].slice(0, 5)                                // length
        ];
        for (const data of variants) assert.equal(matchUntouchedStarter(data), null);
    });

    test("non-arrays never match", () => {
        for (const v of [null, {}, "[]", { books: starters.D.data }]) assert.equal(matchUntouchedStarter(v), null);
    });
});

describe("detectSourceShape", () => {
    test("classifies inputs", () => {
        assert.equal(detectSourceShape([]), "legacy-array");
        assert.equal(detectSourceShape(edge.v2Envelope), "v2-envelope");
        assert.equal(detectSourceShape({ schemaVersion: 3, books: [] }), "newer-version");
        for (const v of [null, {}, "x", 5, { schemaVersion: 2 }, { books: [] }]) {
            assert.equal(detectSourceShape(v), "unknown", JSON.stringify(v));
        }
    });
});

describe("normalizeLibrary", () => {
    test("mixed history: every book kept, ids unique, report consistent", () => {
        const { ok, library, report } = normalizeLibrary(mixed, ctx());
        assert.equal(ok, true);
        assert.equal(library.books.length, mixed.length);
        assert.equal(new Set(library.books.map((b) => b.id)).size, mixed.length);
        assert.ok(library.books.every((b) => isValidId(b.id)));
        assert.equal(report.inputCount, report.bookCount + report.unrecognizedCount);
        assert.deepEqual(library.books.map((b) => b.title), mixed.map((b) => b.title), "order kept");
    });

    test("mixed history: expected repairs and statuses", () => {
        const { library } = normalizeLibrary(mixed, ctx());
        const byTitle = Object.fromEntries(library.books.map((b) => [b.title, b]));
        assert.equal(byTitle["The Hobbit"].favorite, true, "favorited in d84d3f8");
        assert.deepEqual(byTitle["Mistborn"].rejected, { series: "undefined", genre: "undefined" });
        assert.deepEqual(byTitle["Anne of Green Gables"].rejected, { series: "undefined" });
        assert.equal(byTitle["Holes"].status, "unread");
        assert.equal(byTitle["Piranesi"].status, "read");
        const read = library.books.filter((b) => b.status === "read").map((b) => b.title).sort();
        assert.deepEqual(read, ["Circe", "Coraline", "Matilda", "Piranesi", "The Name of the Wind", "Wonder"]);
    });

    test("malformed entries are kept verbatim in `unrecognized`", () => {
        const { library, report } = normalizeLibrary(edge.nonBooks, ctx());
        assert.equal(library.books.length, 1);
        assert.equal(library.books[0].title, "Real Book");
        assert.deepEqual(library.unrecognized, [null, 42, "just text", [], true]);
        assert.equal(report.inputCount, 6);
        assert.equal(report.bookCount + report.unrecognizedCount, 6);
    });

    test("v2 envelope: duplicate/invalid/missing IDs fixed; first owner keeps its ID", () => {
        const { library } = normalizeLibrary(edge.v2Envelope, ctx());
        const [first, dup, invalid, missing] = library.books;
        assert.deepEqual(first, edge.v2Envelope.books[0], "valid record unchanged");
        assert.equal(dup.id, "id-1");
        assert.deepEqual(dup.rejected, { id: first.id });
        assert.equal(invalid.id, "id-2");
        assert.deepEqual(invalid.rejected, { id: "has spaces!", createdAt: "yesterday" });
        assert.equal(invalid.createdAt, NOW_ISO);
        assert.equal(missing.id, "id-3");
        assert.deepEqual(library.unrecognized, [7]);
        assert.deepEqual(library.migration, edge.v2Envelope.migration);
        assert.deepEqual(library.extra, { futureSetting: { theme: "blue" } });
    });

    test("a generated ID never steals an ID that a LATER book owns", () => {
        const seq = ["later", "fresh"];
        const generateId = (isTaken) => { let id; do { id = seq.shift(); } while (isTaken(id)); return id; };
        const { library } = normalizeLibrary([{ title: "A", author: "x" }, { id: "later", title: "B", author: "y" }], { now: NOW, generateId });
        assert.deepEqual(library.books.map((b) => b.id), ["fresh", "later"]);
    });

    test("idempotent on its own output", () => {
        for (const input of [mixed, edge.v2Envelope, edge.nonBooks, ...touched.map((c) => c.data)]) {
            const once = normalizeLibrary(input, ctx()).library;
            const twice = normalizeLibrary(once, { now: new Date("2031-01-01T00:00:00Z"), generateId: () => { throw new Error("no new IDs expected"); } }).library;
            assert.deepEqual(twice, once);
        }
    });

    test("does not mutate its input", () => {
        const input = frozenCopy(edge.v2Envelope);
        const before = JSON.stringify(input);
        normalizeLibrary(input, ctx());
        assert.equal(JSON.stringify(input), before);
    });

    test("refuses unknown shapes and newer versions instead of guessing", () => {
        assert.deepEqual(normalizeLibrary({}, ctx()), { ok: false, error: "unrecognized-shape", shape: "unknown" });
        assert.deepEqual(normalizeLibrary({ schemaVersion: 9, books: [] }, ctx()), { ok: false, error: "newer-version", shape: "newer-version" });
    });
});

describe("migrateLegacy", () => {
    test("no legacy data", () => {
        assert.deepEqual(migrateLegacy(null, ctx()), { ok: true, action: "none" });
    });

    test("each untouched starter variant is skipped -> empty library, zero hearts", () => {
        for (const variant of ["A", "B", "C", "D"]) {
            const r = migrateLegacy(JSON.stringify(starters[variant].data), ctx());
            assert.equal(r.action, "skipped-starter");
            assert.equal(r.variant, variant);
            assert.deepEqual(r.library.books, []);
            assert.equal(r.library.migration.skippedStarterVariant, variant);
            assert.equal(heartCount(r.hearts), 0);
        }
    });

    test("each touched starter variant is migrated in full", () => {
        for (const c of touched) {
            const r = migrateLegacy(JSON.stringify(c.data), ctx());
            assert.equal(r.action, "migrated", `${c.variant}: ${c.action}`);
            assert.equal(r.library.books.length, c.data.length);
            assert.equal(r.library.migration.skippedStarterVariant, null);
        }
    });

    test("variant B dates are repaired during migration, originals kept", () => {
        const c = touched.find((t) => t.variant === "B");
        const { library } = migrateLegacy(JSON.stringify(c.data), ctx());
        assert.deepEqual(library.books.map((b) => b.lastRead),
            ["2026-05-09", "2026-06-24", "2026-07-01", "2026-04-05", "2026-03-17", "2026-05-14"]);
        assert.equal(library.books[1].rejected.lastRead, "2026-06-024");
        assert.ok(library.books.every((b) => b.status === "read"));
    });

    test("migration metadata and timestamps", () => {
        const { library } = migrateLegacy(JSON.stringify(mixed), ctx());
        assert.deepEqual(library.migration, { from: "books", at: NOW_ISO, sourceShape: "legacy-array", skippedStarterVariant: null });
        assert.ok(library.books.every((b) => b.createdAt === NOW_ISO && b.updatedAt === NOW_ISO));
    });

    test("hearts: start at zero; read and previously-read books are ineligible", () => {
        const withPreviouslyRead = [...mixed, { title: "Reread", author: "A", read: "unread", lastRead: "2026-02-01" }];
        const { library, hearts } = migrateLegacy(JSON.stringify(withPreviouslyRead), ctx());
        assert.equal(heartCount(hearts), 0);
        const reasonByTitle = Object.fromEntries(library.books.map((b) => [b.title, hearts.ineligible[b.id] ?? null]));
        assert.equal(reasonByTitle["Piranesi"], "legacy-read");
        assert.equal(reasonByTitle["Matilda"], "legacy-read");
        assert.equal(reasonByTitle["Reread"], "legacy-previously-read");
        assert.equal(reasonByTitle["Holes"], null, "unread, never dated: can still earn a heart");
        assert.equal(reasonByTitle["The Hobbit"], null);
        assert.equal(Object.keys(hearts.ineligible).length, 7);
    });

    test("never drops anything: books + unrecognized = input entries", () => {
        const input = [...mixed, null, 5, ...edge.badValues];
        const r = migrateLegacy(JSON.stringify(input), ctx());
        assert.equal(r.library.books.length + r.library.unrecognized.length, input.length);
        assert.equal(r.report.inputCount, input.length);
    });

    test("prototype pollution in raw legacy text has no effect", () => {
        const r = migrateLegacy(edge.protoPollutionRaw, ctx());
        assert.equal(r.action, "migrated");
        assert.equal(({}).polluted, undefined);
        assert.equal(Object.getPrototypeOf(r.library.books[0]), Object.prototype);
        assert.deepEqual(r.library.books[0].extra["unsafeKey:__proto__"], { polluted: true });
    });

    test("corrupt or unexpected data returns an error and does not throw", () => {
        assert.deepEqual(migrateLegacy("not json", ctx()), { ok: false, error: "invalid-json" });
        assert.deepEqual(migrateLegacy("", ctx()), { ok: false, error: "invalid-json" });
        assert.deepEqual(migrateLegacy("{}", ctx()), { ok: false, error: "unexpected-shape", shape: "unknown" });
        assert.deepEqual(migrateLegacy('"text"', ctx()), { ok: false, error: "unexpected-shape", shape: "unknown" });
        assert.deepEqual(migrateLegacy("null", ctx()), { ok: false, error: "unexpected-shape", shape: "unknown" });
        assert.deepEqual(migrateLegacy(42, ctx()), { ok: false, error: "invalid-json" });
    });

    test("an empty legacy array migrates to an empty library", () => {
        const r = migrateLegacy("[]", ctx());
        assert.equal(r.action, "migrated");
        assert.deepEqual(r.library.books, []);
    });

    test("does not modify the raw text it was given (strings are immutable, but the object graph is new)", () => {
        const raw = JSON.stringify(mixed);
        const r = migrateLegacy(raw, ctx());
        assert.equal(raw, JSON.stringify(mixed));
        assert.notEqual(r.library.books[0], mixed[0]);
    });
});

describe("Phase 2 storage metadata (D9)", () => {
    const base = { schemaVersion: 2, books: [], unrecognized: [] };

    test("valid revision, savedAt, heartTx and heartIneligible are carried, not moved to extra", () => {
        const input = { ...base, revision: 7, savedAt: NOW_ISO, heartTx: "tx-1", heartIneligible: { "b-1": "imported-read" } };
        const { library, report } = normalizeLibrary(input, ctx());
        assert.equal(library.revision, 7);
        assert.equal(library.savedAt, NOW_ISO);
        assert.equal(library.heartTx, "tx-1");
        assert.deepEqual(library.heartIneligible, { "b-1": "imported-read" });
        assert.equal(library.extra, undefined);
        assert.deepEqual(report.issues, []);
    });

    test("invalid metadata is kept in extra under invalid:<name>, never dropped", () => {
        const input = { ...base, revision: -1, savedAt: "yesterday", heartTx: "bad id", heartIneligible: { "ok-1": "legacy-read", "bad id": "x", "ok-2": "Bad Reason" } };
        const { library, report } = normalizeLibrary(input, ctx());
        assert.deepEqual(library.extra, {
            "invalid:revision": -1,
            "invalid:savedAt": "yesterday",
            "invalid:heartTx": "bad id",
            "invalid:heartIneligible": { "bad id": "x", "ok-2": "Bad Reason" }
        });
        assert.deepEqual(library.heartIneligible, { "ok-1": "legacy-read" });
        assert.equal(report.issues.filter((i) => i.code === "invalid-metadata").length, 4);
    });

    test("idempotent with metadata", () => {
        const input = { ...base, revision: 3, savedAt: NOW_ISO, heartTx: "tx-1", heartIneligible: {}, extra: { "invalid:revision": "x" } };
        const once = normalizeLibrary(input, ctx()).library;
        assert.deepEqual(normalizeLibrary(once, ctx()).library, once);
    });
});

describe("Phase 2 review fixes: invalid metadata is never overwritten", () => {
    const base = { schemaVersion: 2, books: [], unrecognized: [] };

    test("a colliding key in `extra` does not overwrite invalid metadata (or vice versa)", () => {
        const input = { ...base, revision: "seven", extra: { "invalid:revision": "kept from before" } };
        const { library, report } = normalizeLibrary(input, ctx());
        assert.deepEqual(library.extra, { "invalid:revision": "kept from before", "invalid:revision#2": "seven" });
        const issue = report.issues.find((i) => i.code === "invalid-metadata");
        assert.equal(issue.detail, "invalid:revision#2", "the report says where it was kept");
    });

    test("an unknown top-level field named like invalid metadata is kept too", () => {
        const input = { ...base, heartTx: "bad id", "invalid:heartTx": "top-level", extra: { "invalid:heartTx": "from extra" } };
        const { library } = normalizeLibrary(input, ctx());
        assert.deepEqual(library.extra, {
            "invalid:heartTx": "from extra",
            "invalid:heartTx#2": "top-level",
            "invalid:heartTx#3": "bad id"
        });
    });

    test("an unknown top-level field colliding with `extra` keeps both", () => {
        const { library } = normalizeLibrary({ ...base, sparkle: 2, extra: { sparkle: 1 } }, ctx());
        assert.deepEqual(library.extra, { sparkle: 1, "sparkle#2": 2 });
    });

    test("stable after saving: normalizing the result again changes nothing", () => {
        const once = normalizeLibrary({ ...base, revision: -4, sparkle: 2, extra: { sparkle: 1, "invalid:revision": "x" } }, ctx()).library;
        assert.deepEqual(normalizeLibrary(once, ctx()).library, once);
    });
});

describe("Audit 2 fix F1: a malformed `unrecognized` or `migration` is kept, never dropped", () => {
    const base = { schemaVersion: 2, books: [] };

    for (const bad of [{ not: "an array" }, "text", 7, null]) {
        test(`unrecognized ${JSON.stringify(bad)} is kept in extra and reported`, () => {
            const { library, report } = normalizeLibrary({ ...base, unrecognized: bad }, ctx());
            assert.deepEqual(library.unrecognized, []);
            assert.deepEqual(library.extra, { "invalid:unrecognized": bad });
            assert.ok(report.issues.some((i) => i.code === "invalid-metadata" && i.field === "unrecognized"));
        });
    }

    for (const bad of ["weird", null, [1, 2], 0]) {
        test(`migration ${JSON.stringify(bad)} is kept in extra and reported`, () => {
            const { library, report } = normalizeLibrary({ ...base, unrecognized: [], migration: bad }, ctx());
            assert.equal("migration" in library, false);
            assert.deepEqual(library.extra, { "invalid:migration": bad });
            assert.ok(report.issues.some((i) => i.code === "invalid-metadata" && i.field === "migration"));
        });
    }

    test("valid values are unchanged and stable after saving; collisions get #2", () => {
        const valid = normalizeLibrary({ ...base, unrecognized: [1], migration: { from: "books" } }, ctx());
        assert.deepEqual(valid.report.issues, []);
        const once = normalizeLibrary({ ...base, unrecognized: "x", extra: { "invalid:unrecognized": "older" } }, ctx()).library;
        assert.deepEqual(once.extra, { "invalid:unrecognized": "older", "invalid:unrecognized#2": "x" });
        assert.deepEqual(normalizeLibrary(once, ctx()).library, once);
    });
});
