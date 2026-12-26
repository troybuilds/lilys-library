// Phase 6 view model: Lily's Heart Jar. The count is the store's
// (snapshot.heartCount), never worked out from the books; the jar shows only
// while a trustworthy library is on screen. Pure functions over frozen state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { heartJar, buildViewModel, MAX_DRAWN_HEARTS } from "../js/view.js";
import { HEART_JAR_TEXT, heartCountText, heartEarnedText } from "../js/text.js";
import { frozenCopy } from "./helpers.js";

const book = (id, status) => ({
    id, title: `Book ${id}`, author: "Author", series: "", genre: "", status, rating: null,
    lastRead: null, favorite: false, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
});
const snapshot = (overrides = {}) => ({
    status: "ready", mode: "persistent", library: { books: [] }, notices: [], recovery: null,
    memorySessionAvailable: false, unfinishedSave: null, heartCount: 0, ...overrides
});
const appState = (snap = {}, extra = {}) => frozenCopy({
    snapshot: snapshot(snap), query: "", filter: "all", lastSaved: null, editing: null, formErrors: {}, messages: [],
    saving: false, flow: null, backupDownloaded: false, celebration: null, today: "2026-12-20", ...extra
});

describe("the count", () => {
    test("comes from snapshot.heartCount, not from the books", () => {
        const books = [book("a", "read"), book("b", "read"), book("c", "unread")];
        assert.equal(heartJar(appState({ library: { books }, heartCount: 0 })).count, 0, "Read books without hearts (migrated) add nothing");
        assert.equal(heartJar(appState({ library: { books: [] }, heartCount: 4 })).count, 4, "hearts of deleted books stay");
        assert.equal(heartJar(appState({ library: { books }, heartCount: 7 })).countText, "7 hearts");
    });

    test("singular and plural", () => {
        assert.equal(heartJar(appState({ heartCount: 0 })).countText, "0 hearts");
        assert.equal(heartJar(appState({ heartCount: 1 })).countText, "1 heart");
        assert.equal(heartJar(appState({ heartCount: 2 })).countText, "2 hearts");
        assert.equal(heartCountText(1), "1 heart");
    });

    test("a missing or invalid count shows as an empty jar", () => {
        for (const heartCount of [undefined, null, -3, 1.5, "3", Number.NaN]) {
            const jar = heartJar(appState({ heartCount }));
            assert.equal(jar.count, 0, String(heartCount));
            assert.equal(jar.drawn, 0);
        }
    });
});

describe("wording", () => {
    test("heading, caption and the empty state", () => {
        const empty = heartJar(appState());
        assert.equal(empty.heading, "Lily's Heart Jar");
        assert.equal(empty.caption, "Every eligible book earns a heart. Hearts stay forever.");
        assert.equal(empty.empty, HEART_JAR_TEXT.empty);
        assert.match(empty.empty, /first heart/);
        assert.equal(heartJar(appState({ heartCount: 1 })).empty, null, "no empty message once a heart is there");
        assert.equal(heartJar(appState({ heartCount: 1 })).caption, HEART_JAR_TEXT.caption);
    });

    test("the earned-heart announcement", () => {
        assert.equal(heartEarnedText(1, 1), "You earned a heart! Your jar now holds 1 heart.");
        assert.equal(heartEarnedText(1, 5), "You earned a heart! Your jar now holds 5 hearts.");
        assert.equal(heartEarnedText(3, 8), "You earned 3 hearts! Your jar now holds 8 hearts.");
    });
});

describe("drawn hearts", () => {
    test(`at most ${MAX_DRAWN_HEARTS} are drawn, then "+N more"`, () => {
        assert.equal(MAX_DRAWN_HEARTS, 50);
        const cases = [[0, 0, 0, null], [1, 1, 0, null], [49, 49, 0, null], [50, 50, 0, null], [51, 50, 1, "+1 more"], [173, 50, 123, "+123 more"]];
        for (const [count, drawn, more, moreText] of cases) {
            const jar = heartJar(appState({ heartCount: count }));
            assert.deepEqual([jar.drawn, jar.more, jar.moreText], [drawn, more, moreText], String(count));
        }
    });
});

describe("visibility", () => {
    test("shown when a library is on screen", () => {
        for (const status of ["ready", "read-only", "unavailable"]) {
            assert.equal(heartJar(appState({ status })).visible, true, status);
        }
        assert.equal(heartJar(appState({ status: "unavailable", mode: "memory" })).visible, true, "memory session");
        assert.equal(heartJar(appState({ status: "ready", mode: "memory" })).visible, true);
    });

    test("hidden while loading, busy, in recovery or for newer-version data", () => {
        for (const status of ["loading", "busy", "recovery", "newer-version"]) {
            assert.equal(heartJar(appState({ status, heartCount: 3 })).visible, false, status);
        }
    });

    test("part of the whole view model", () => {
        const vm = buildViewModel(appState({ heartCount: 2 }));
        assert.equal(vm.heartJar.countText, "2 hearts");
        assert.equal(vm.heartJar.visible, true);
    });
});

describe("celebration", () => {
    test("none without a celebration in the app state", () => {
        const jar = heartJar(appState({ heartCount: 3 }));
        assert.equal(jar.celebration, null);
        assert.equal(jar.announcement, null);
        assert.equal(heartJar(appState({ heartCount: 3 }, { celebration: undefined })).celebration, null, "Phase 5 state");
    });

    test("passed through with its token and the number earned", () => {
        const jar = heartJar(appState({ heartCount: 4 }, { celebration: { token: 7, earned: 2 } }));
        assert.deepEqual(jar.celebration, { token: 7, earned: 2 });
        assert.equal(jar.announcement, "You earned 2 hearts! Your jar now holds 4 hearts.");
    });

    test("still passed through while the jar is hidden, so the renderer can mark it seen", () => {
        const jar = heartJar(appState({ status: "busy", heartCount: 4 }, { celebration: { token: 3, earned: 1 } }));
        assert.equal(jar.visible, false);
        assert.deepEqual(jar.celebration, { token: 3, earned: 1 });
    });
});
