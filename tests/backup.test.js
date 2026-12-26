import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildExport, exportFile, rawDownloadFile, EXPORT_APP } from "../js/backup.js";
import { NOW } from "./helpers.js";

const state = {
    library: {
        schemaVersion: 2, revision: 9, savedAt: NOW.toISOString(), heartTx: "t1",
        books: [{ id: "b1", title: "T", extra: { pageCount: 3 }, rejected: { rating: 7 } }],
        unrecognized: [42], migration: { from: "books" }, heartIneligible: { b0: "legacy-read" }, extra: { theme: "blue" }
    },
    hearts: { version: 1, awarded: { b1: NOW.toISOString() }, ineligible: { b0: "legacy-read" }, tx: { id: "t1", awarded: ["b1"], at: NOW.toISOString() } }
};

describe("buildExport", () => {
    test("contains everything needed for a full restore", () => {
        const data = buildExport(state, NOW);
        assert.equal(data.app, EXPORT_APP);
        assert.equal(data.schemaVersion, 2);
        assert.equal(data.exportedAt, NOW.toISOString());
        assert.deepEqual(data.library.books, state.library.books, "extra and rejected kept");
        assert.deepEqual(data.library.unrecognized, [42]);
        assert.deepEqual(data.library.heartIneligible, { b0: "legacy-read" });
        assert.deepEqual(data.library.extra, { theme: "blue" });
        assert.deepEqual(data.hearts.awarded, state.hearts.awarded);
    });

    test("leaves out storage-only fields", () => {
        const data = buildExport(state, NOW);
        for (const key of ["revision", "savedAt", "heartTx"]) assert.equal(key in data.library, false, key);
        assert.equal("tx" in data.hearts, false);
    });

    test("is a copy, not a reference", () => {
        const data = buildExport(state, NOW);
        data.library.books[0].title = "changed";
        assert.equal(state.library.books[0].title, "T");
    });
});

describe("files", () => {
    test("exportFile is named by the local date and is valid JSON", () => {
        const file = exportFile(state, new Date(2026, 11, 20, 23, 30));
        assert.equal(file.filename, "lilys-library-backup-2026-12-20.json");
        assert.equal(file.mimeType, "application/json");
        assert.equal(JSON.parse(file.text).app, EXPORT_APP);
    });

    test("rawDownloadFile keeps the text byte for byte with a safe name", () => {
        const raw = "{damaged \u2764 \u0000 \"quotes\"";
        const file = rawDownloadFile("lilysLibrary.corrupt.books.2026-12-20T18:00:00.000Z.abc", raw, NOW);
        assert.equal(file.text, raw);
        assert.match(file.filename, /^lilys-library-corrupt-books-2026-12-20T18-00-00-000Z-abc-2026-12-20T18-00-00-000Z\.txt$/);
        assert.equal(rawDownloadFile("books", "[]", NOW).filename.startsWith("lilys-library-books-"), true);
        assert.throws(() => rawDownloadFile("books", null, NOW), TypeError);
    });
});
