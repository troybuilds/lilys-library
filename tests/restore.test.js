// Phase 5: export contents, and checking a backup file before import
// (restore.js). Pure: nothing here touches storage except building the
// source library with the real store.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { parseBackup, restoreLibrary, MAX_BACKUP_BYTES } from "../js/restore.js";
import { buildExport, EXPORT_APP } from "../js/backup.js";
import { BOOK_FIELDS } from "../js/book.js";
import { SCHEMA_VERSION } from "../js/legacy.js";
import { createHeartsRecord } from "../js/hearts.js";
import { assertNoLegacyViolations } from "./support/memoryStorage.js";
import { exportedBackup, edited } from "./support/backupHelpers.js";
import { deepFreeze } from "./helpers.js";

after(() => assertNoLegacyViolations());

const NOW = new Date("2026-12-25T12:00:00.000Z");
const parse = (text) => parseBackup(text, { now: NOW });

let backup;
before(async () => {
    backup = await exportedBackup();
});

describe("export contents", () => {
    test("a complete backup: format, version, timestamp, every book field, IDs, Heart Jar", () => {
        const { data, source } = backup;
        const state = source.getState();
        assert.deepEqual(Object.keys(data), ["app", "schemaVersion", "exportedAt", "library", "hearts"]);
        assert.equal(data.app, EXPORT_APP);
        assert.equal(data.schemaVersion, SCHEMA_VERSION);
        assert.match(data.exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.deepEqual(data.library.books, JSON.parse(JSON.stringify(state.library.books)), "every book exactly, in order");
        for (const book of data.library.books) for (const field of BOOK_FIELDS) assert.ok(field in book, `${book.title}: ${field}`);
        const dune = data.library.books.find((b) => b.title === "Dune");
        assert.deepEqual(
            [dune.id, dune.rating, dune.favorite, dune.status, dune.series, dune.genre, dune.lastRead],
            [backup.duneId, 5, true, "read", "Dune Chronicles", "Science Fiction", "2026-10-31"]
        );
        assert.ok(dune.createdAt && dune.updatedAt);
        assert.deepEqual(data.hearts.awarded, state.hearts.awarded, "earned hearts");
        assert.deepEqual(data.hearts.ineligible, state.hearts.ineligible, "books that can't earn one");
        assert.deepEqual(data.library.heartIneligible, state.library.heartIneligible);
        assert.deepEqual(data.library.migration, state.library.migration, "migration details");
        assert.deepEqual(data.library.unrecognized, []);
        const old = data.library.books.find((b) => b.title === "Old Favourite");
        assert.deepEqual(old.extra, { notes: "first edition" }, "unknown fields from v1 are exported too");
    });

    test("storage-only details of this browser are left out", () => {
        const { data } = backup;
        for (const key of ["revision", "savedAt", "heartTx"]) assert.equal(key in data.library, false, key);
        assert.equal("tx" in data.hearts, false, "no save journal");
    });

    test("the file name says Lily's Library, backup, and the export date; it is JSON", () => {
        assert.match(backup.file.filename, /^lilys-library-backup-\d{4}-\d{2}-\d{2}\.json$/);
        assert.equal(backup.file.mimeType, "application/json");
    });

    test("building an export never changes the state it reads", () => {
        const state = deepFreeze({ library: JSON.parse(JSON.stringify(backup.source.getState().library)), hearts: JSON.parse(JSON.stringify(backup.source.getState().hearts)) });
        assert.doesNotThrow(() => buildExport(state, NOW));
    });
});

describe("a valid backup", () => {
    test("is accepted exactly as exported, with a summary for the preview", () => {
        const result = parse(backup.text);
        assert.equal(result.ok, true);
        assert.deepEqual(result.backup.library.books, backup.data.library.books, "books and IDs exactly");
        assert.deepEqual(result.backup.hearts.awarded, backup.data.hearts.awarded);
        assert.deepEqual(result.backup.hearts.ineligible, backup.data.hearts.ineligible);
        assert.deepEqual(result.backup.library.heartIneligible, backup.data.library.heartIneligible);
        assert.deepEqual(result.summary, {
            exportedAt: backup.data.exportedAt, books: 3, read: 2, unread: 1, favorites: 1, hearts: 1,
            unrecognized: 0, booksWithExtra: 1, preservedFields: []
        });
    });

    test("a byte-order mark at the start is fine", () => {
        assert.equal(parse(`\uFEFF${backup.text}`).ok, true);
    });

    test("an empty library is a valid backup", () => {
        const text = edited(backup.data, (d) => {
            d.library.books = [];
            d.library.heartIneligible = {};
        });
        const result = parse(text);
        assert.equal(result.ok, true);
        assert.equal(result.summary.books, 0);
    });

    test("book text is kept as plain data, whatever it contains", () => {
        const hostile = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
        const text = edited(backup.data, (d) => { d.library.books[1].title = hostile; });
        const result = parse(text);
        assert.equal(result.ok, true);
        assert.equal(result.backup.library.books[1].title, hostile);
    });
});

describe("unknown fields are kept, never dropped", () => {
    test("in books, the library, the Heart Jar and the file itself", () => {
        const text = edited(backup.data, (d) => {
            d.library.books[2].shelf = "Living room";
            d.library.coverTheme = "blue";
            d.hearts.jarColor = "pink";
            d.comment = "made on my laptop";
        });
        const result = parse(text);
        assert.equal(result.ok, true);
        assert.equal(result.backup.library.books[2].extra.shelf, "Living room");
        assert.equal(result.backup.library.extra.coverTheme, "blue");
        assert.equal(result.backup.hearts.extra.jarColor, "pink");
        assert.equal(result.backup.library.extra["backupFile:comment"], "made on my laptop");
        assert.deepEqual(result.summary.preservedFields, ["comment"]);
        assert.equal(result.summary.booksWithExtra, 2);
    });

    test("kept entries that aren't books stay as they are", () => {
        const text = edited(backup.data, (d) => { d.library.unrecognized = ["a stray note", 42]; });
        const result = parse(text);
        assert.deepEqual(result.backup.library.unrecognized, ["a stray note", 42]);
        assert.equal(result.summary.unrecognized, 2);
    });

    test("a save journal or storage details in the file are not imported", () => {
        const text = edited(backup.data, (d) => {
            d.hearts.tx = { id: "tx-1", awarded: [], at: "2026-12-01T00:00:00.000Z" };
            d.library.revision = 99;
            d.library.savedAt = "2026-12-01T00:00:00.000Z";
            d.library.heartTx = "tx-1";
        });
        const result = parse(text);
        assert.equal(result.ok, true);
        assert.equal("tx" in result.backup.hearts, false);
        for (const key of ["revision", "savedAt", "heartTx"]) assert.equal(key in result.backup.library, false, key);
    });
});

describe("refused files", () => {
    const refused = (text, error) => {
        const result = parse(text);
        assert.equal(result.ok, false, `refused (${error})`);
        assert.equal(result.error, error);
        return result.problems;
    };

    test("not JSON, or not text", () => {
        refused("{ not json", "not-json");
        refused("", "not-json");
        refused(backup.text.slice(0, -20), "not-json");
        assert.equal(parseBackup(undefined, { now: NOW }).error, "not-json");
    });

    test("too large", () => {
        refused(" ".repeat(MAX_BACKUP_BYTES + 1), "too-large");
    });

    test("a v1 book list, or some other JSON", () => {
        refused(JSON.stringify([{ title: "Dune" }]), "legacy-list");
        refused(JSON.stringify({ books: [] }), "not-a-backup");
        refused(JSON.stringify("lilys-library"), "not-a-backup");
        refused(edited(backup.data, (d) => { d.app = "another-app"; }), "not-a-backup");
        refused(edited(backup.data, (d) => { delete d.app; }), "not-a-backup");
    });

    test("a backup from a newer version (file, library or Heart Jar)", () => {
        refused(edited(backup.data, (d) => { d.schemaVersion = SCHEMA_VERSION + 1; }), "newer-version");
        refused(edited(backup.data, (d) => { d.library.schemaVersion = SCHEMA_VERSION + 1; }), "newer-version");
        refused(edited(backup.data, (d) => { d.hearts.version = 2; }), "newer-version");
        refused(edited(backup.data, (d) => { d.schemaVersion = 99; d.library = "anything"; }), "newer-version", "newer wins over other problems");
    });

    test("an unsupported or missing format version", () => {
        refused(edited(backup.data, (d) => { d.schemaVersion = 1; }), "unsupported-version");
        refused(edited(backup.data, (d) => { d.schemaVersion = "2"; }), "unsupported-version");
        const problems = refused(edited(backup.data, (d) => { delete d.schemaVersion; }), "missing-parts");
        assert.deepEqual(problems, ["It doesn't include its format version."]);
    });

    test("missing parts are listed", () => {
        const cases = [
            [(d) => { delete d.exportedAt; }, "It doesn't include the date it was exported."],
            [(d) => { d.exportedAt = "yesterday"; }, "It doesn't include the date it was exported."],
            [(d) => { delete d.library; }, "It doesn't include the library."],
            [(d) => { delete d.library.books; }, "It doesn't include the list of books."],
            [(d) => { d.library.books = {}; }, "It doesn't include the list of books."],
            [(d) => { delete d.library.unrecognized; }, "It doesn't include the list of kept entries."],
            [(d) => { delete d.library.heartIneligible; }, "It doesn't include the Heart Jar notes in the library."],
            [(d) => { delete d.library.schemaVersion; }, "It doesn't include the library's format version."],
            [(d) => { delete d.hearts; }, "It doesn't include the Heart Jar."],
            [(d) => { d.hearts = []; }, "It doesn't include the Heart Jar."]
        ];
        for (const [edit, expected] of cases) assert.deepEqual(refused(edited(backup.data, edit), "missing-parts"), [expected], expected);
    });

    test("invalid book records, each explained", () => {
        const cases = [
            [(d) => { delete d.library.books[1].rating; }, "Book 2 (“Dune”) is missing its rating."],
            [(d) => { delete d.library.books[1].id; }, "Book 2 (“Dune”) is missing its ID."],
            [(d) => { d.library.books[1].rating = 7; }, "Book 2 (“Dune”) has a rating that isn't a whole number from 1 to 5."],
            [(d) => { d.library.books[1].rating = "5"; }, "Book 2 (“Dune”) has a rating that isn't stored the way this app saves it."],
            [(d) => { d.library.books[1].rating = 0; }, "Book 2 (“Dune”) has a rating that isn't a whole number from 1 to 5."],
            [(d) => { d.library.books[1].status = "finished"; }, "Book 2 (“Dune”) has a Read/Unread status that isn't “read” or “unread”."],
            [(d) => { d.library.books[1].lastRead = "2026-02-30"; }, "Book 2 (“Dune”) has a Last Read date that isn't a real date."],
            [(d) => { d.library.books[1].favorite = "yes"; }, "Book 2 (“Dune”) has a favorite setting that isn't true or false."],
            [(d) => { d.library.books[1].createdAt = "last week"; }, "Book 2 (“Dune”) has a date added that isn't a valid date and time."],
            [(d) => { d.library.books[1].title = { text: "Dune" }; }, "Book 2 has a title that isn't text."],
            [(d) => { d.library.books[1].title = "  Dune  "; }, "Book 2 (“Dune”) has a title that isn't stored the way this app saves it."],
            [(d) => { d.library.books[1].id = "has spaces!"; }, "Book 2 (“Dune”) has an ID that isn't valid."],
            [(d) => { d.library.books[2].id = d.library.books[1].id; }, "Book 3 (“The Hobbit”) has the same ID as another book."],
            [(d) => { d.library.books[1] = "Dune"; }, "Book 2 isn't a book record."],
            [(d) => { d.library.books[1].extra = "oops"; }, "Book 2 (“Dune”) has extra information that isn't valid."]
        ];
        for (const [edit, expected] of cases) {
            const problems = refused(edited(backup.data, edit), "invalid-books");
            assert.ok(problems.includes(expected), `${expected}\n  got: ${problems.join(" | ")}`);
        }
    });

    test("every problem is listed, not just the first", () => {
        const problems = refused(edited(backup.data, (d) => {
            d.library.books[0].rating = 9;
            d.library.books[2].status = "maybe";
        }), "invalid-books");
        assert.equal(problems.length, 2);
    });

    test("invalid library-level Heart Jar notes", () => {
        refused(edited(backup.data, (d) => { d.library.heartIneligible["bad id!"] = "legacy-read"; }), "invalid-books");
    });

    test("an invalid Heart Jar", () => {
        refused(edited(backup.data, (d) => { d.hearts.awarded.someBook = "not a time"; }), "invalid-hearts");
        refused(edited(backup.data, (d) => { d.hearts.awarded = []; }), "invalid-hearts");
        refused(edited(backup.data, (d) => { delete d.hearts.version; }), "invalid-hearts");
        const id = backup.data.library.books[1].id;
        const problems = refused(edited(backup.data, (d) => { d.hearts.ineligible[id] = "legacy-read"; }), "invalid-hearts");
        assert.match(problems[0], /both earning a heart and not able to earn one/);
    });

    test("inconsistent: a Read book with no Heart Jar record", () => {
        const id = backup.data.library.books[1].id;
        const problems = refused(edited(backup.data, (d) => { delete d.hearts.awarded[id]; }), "inconsistent");
        assert.deepEqual(problems, ["Book 2 (“Dune”) is marked Read but has no Heart Jar record."]);
    });

    test("a heart for a book that was deleted is fine (hearts are permanent)", () => {
        const text = edited(backup.data, (d) => { d.hearts.awarded["deleted-book-1"] = "2026-01-01T00:00:00.000Z"; });
        const result = parse(text);
        assert.equal(result.ok, true);
        assert.equal(result.summary.hearts, 2);
    });
});

describe("the restore operation", () => {
    test("the library becomes exactly the backup's; every heart is kept (backup and current)", () => {
        const parsed = parse(backup.text).backup;
        const current = deepFreeze({
            library: { schemaVersion: 2, books: [], unrecognized: [], heartIneligible: {} },
            hearts: { ...createHeartsRecord(), awarded: { "current-only": "2026-12-01T00:00:00.000Z" } }
        });
        const result = restoreLibrary(deepFreeze(JSON.parse(JSON.stringify(parsed))))(current);
        assert.equal(result.changed, true);
        assert.deepEqual(result.library, parsed.library);
        assert.deepEqual(Object.keys(result.hearts.awarded).sort(), [...Object.keys(parsed.hearts.awarded), "current-only"].sort());
        for (const id of Object.keys(parsed.library.heartIneligible)) assert.ok(id in result.hearts.ineligible, id);
        assert.deepEqual(result.awarded, [], "a restore never awards a new heart");
    });
});
