// The storage layer: loading, migration, saving, multi-tab safety, recovery.
//
// Everything goes through an injected Storage-like object (window.localStorage
// in the app, a fake in tests), an injected clock and ID generator, and an
// optional Web Locks API lock manager.
//
// Saving ("commit") applies an operation from library.js to the LATEST stored
// state, inside a cross-tab lock:
//   - With the Web Locks API, commits from all tabs are serialized by the
//     browser.
//   - Without it, a localStorage lease is used. That lease is best-effort:
//     localStorage has no atomic compare-and-set, so it cannot guarantee
//     mutual exclusion. The fallback therefore re-checks immediately before
//     EACH write (Heart Jar, then books) that the lease is still ours and
//     that both stored records are exactly what it read or last wrote, and
//     rejects the save as a conflict whenever it cannot establish that. If
//     that check fails between the two writes, the books are not written and
//     the Heart Jar is not rolled back: its journal entry is left for the
//     next load to recover (see below). This narrows the race window; it
//     does not make the lease atomic.
// Neither the revision number nor these checks make two separate keys
// atomic; the Heart Jar write order, rollback and save journal below handle
// failures between the two writes.
//
// Write order for a save that changes the Heart Jar:
//   1. Heart Jar (with a journal entry `tx`)   2. books (with `heartTx`)
// If 2 fails, 1 is rolled back, but only when that is certainly safe: the
// lock is still held, the Heart Jar still holds exactly the record this save
// wrote, and the library is exactly as expected (rollbackHearts). An old
// Heart Jar is never written back over a record another tab may have written.
// If the rollback is unsafe or fails while this save's record is still in
// place, the heart is kept (it is permanent), the tab stops saving, and the
// next load detects the mismatch (tx != heartTx) and recovers it.
// The journal holds everything the books write would have added in that save:
// every NEW book (whether or not it earned a heart), each existing book that
// earned one, new library ineligibility marks and new unrecognized entries.
// On the next load, new books that never reached storage are restored under
// their original IDs (so re-adding one can never earn a second heart), the
// marks and entries are restored, and the mismatch is reported and recorded
// as resolved. An edited book still exists under its ID, so marking it Read
// again earns nothing. No path can award a heart twice.
//
// While a journal entry is unresolved (hearts.tx.id != books.heartTx), no
// commit is applied in any tab: it would overwrite the books the journal is
// waiting to restore. If recovery cannot complete, the store stays read-only.
//
// Every write made while loading (migration, repair, Heart Jar rebuild,
// journal recovery) is preceded by the same checks as a commit: the lock is
// still held and both stored values are exactly what this load read (or
// last wrote). If not, the load stops and reports "busy".
//
// The original v1 `books` key is only ever read (storageSafe.js refuses to
// write it).

import { KEYS, LEGACY_KEY, KEY_PREFIXES, LOCK_NAME, isBackupKey, isDeletableBackupKey } from "./storageKeys.js";
import { safeGet, safeSet, safeRemove, listOurKeys, probeWritable } from "./storageSafe.js";
import { migrateLegacy, normalizeLibrary, detectSourceShape, SCHEMA_VERSION } from "./legacy.js";
import {
    createHeartsRecord,
    normalizeHeartsRecord,
    isNewerHeartsRecord,
    mergeHeartRecords,
    heartCount
} from "./hearts.js";
import { emptyLibrary, syncIneligible, reconcileHearts, rebuildHearts, heartsDiffer, markRegeneratedIds } from "./library.js";
import { toTimestamp, todayDateOnly } from "./dates.js";
import { isPlainObject, normalizeBook } from "./book.js";
import { createIdGenerator } from "./ids.js";
import { exportFile, rawDownloadFile } from "./backup.js";
import { parseBackup, restoreLibrary } from "./restore.js";

export const STATUS = Object.freeze({
    LOADING: "loading",
    READY: "ready",
    READ_ONLY: "read-only",
    RECOVERY: "recovery",
    NEWER_VERSION: "newer-version",
    UNAVAILABLE: "unavailable",
    BUSY: "busy"
});

// The retry window (retries x retryDelayMs = 6 s) is longer than a lease
// lives (ttlMs = 5 s), so a lease left behind by a tab that crashed always
// expires while a newly opened tab is still waiting for it.
export const DEFAULT_LEASE = Object.freeze({ ttlMs: 5000, settleMs: 50, retryDelayMs: 100, retries: 60 });

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function envelopeText(library, { revision, savedAt, heartTx }) {
    const envelope = { schemaVersion: SCHEMA_VERSION, revision, savedAt };
    if (heartTx) envelope.heartTx = heartTx;
    envelope.books = library.books;
    envelope.unrecognized = library.unrecognized ?? [];
    if (isPlainObject(library.migration)) envelope.migration = library.migration;
    envelope.heartIneligible = library.heartIneligible ?? {};
    if (library.extra && Object.keys(library.extra).length > 0) envelope.extra = library.extra;
    return JSON.stringify(envelope);
}

function splitEnvelope(normalized) {
    const { revision = 0, savedAt = null, heartTx = null, heartIneligible = {}, ...rest } = normalized;
    return { library: { ...rest, heartIneligible }, revision, savedAt, heartTx };
}

/**
 * @param {object} options
 * @param {Storage | null} options.storage  null when storage is unavailable
 * @param {() => Date} [options.now]
 * @param {(isTaken?: (id: string) => boolean) => string} [options.generateId]
 * @param {string} [options.tabId]
 * @param {{ request: Function } | null} [options.locks]  Web Locks API lock manager
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {Partial<typeof DEFAULT_LEASE>} [options.lease]
 * @param {{ afterRead?: (info: object) => Promise<void>,
 *           beforeCheck?: (info: { op: string, step: string }) => void }} [options.hooks]
 *   (ops: "commit" | "initial" | "migrate" | "discard"; an import's writes use "commit")
 *   test seams; beforeCheck runs (synchronously) just before each pre-write check
 */
export function createStore(options) {
    const storage = options.storage ?? null;
    const now = options.now ?? (() => new Date());
    const generateId = options.generateId ?? createIdGenerator();
    const tabId = options.tabId ?? generateId();
    const locks = options.locks ?? null;
    const sleep = options.sleep ?? defaultSleep;
    const lease = { ...DEFAULT_LEASE, ...(options.lease ?? {}) };
    const hooks = options.hooks ?? {};

    let state = initialState();

    // Set when a write fails because storage refuses writes altogether
    // (SecurityError and the like), as opposed to being full ("quota").
    let writeBlocked = false;
    // Set when a write fails because storage is full.
    let quotaHit = false;
    // Statuses whose snapshot holds the complete stored view (including any
    // journaled books not yet restored), so a memory-only session started
    // from it leaves nothing out. "busy" is not one of them: its view is empty.
    const BLOCKABLE = new Set([STATUS.READY, STATUS.READ_ONLY]);

    function track(result) {
        if (!result.ok && result.error === "unavailable") writeBlocked = true;
        if (!result.ok && result.error === "quota") quotaHit = true;
        return result;
    }

    function put(key, value) {
        return track(safeSet(storage, key, value));
    }

    function del(key) {
        return track(safeRemove(storage, key));
    }

    function initialState() {
        return {
            status: STATUS.LOADING,
            mode: "persistent",
            library: emptyLibrary(),
            hearts: createHeartsRecord(),
            revision: 0,
            heartTx: null,
            notices: [],
            recovery: null,
            // I1: a load ended read-only because storage is full; a
            // memory-only session may be started from its (complete) view.
            memoryFallback: false
        };
    }

    // Operations within this tab run one at a time.
    let queue = Promise.resolve();
    function enqueue(task) {
        const run = queue.then(task);
        queue = run.catch(() => {});
        return run;
    }

    function context() {
        const at = now();
        return { now: at, today: todayDateOnly(at), generateId };
    }

    function notice(code, detail = {}) {
        state.notices.push({ code, ...detail });
    }

    function snapshot() {
        return {
            status: state.status,
            mode: state.mode,
            library: state.library,
            hearts: state.hearts,
            heartCount: heartCount(state.hearts),
            revision: state.revision,
            notices: state.notices.slice(),
            recovery: state.recovery
                ? { source: state.recovery.source, quarantineKey: state.recovery.quarantineKey ?? null, error: state.recovery.error ?? null }
                : null,
            lockMode: locks ? "web-locks" : "lease",
            memorySessionAvailable: memorySessionAvailable(),
            unfinishedSave: unresolvedSave() ? { pending: unresolvedNotice().pending ?? [] } : null,
            tabId
        };
    }

    /**
     * A memory-only session may start only from a complete view of the
     * stored data: storage refuses writes (D11), or a load ended read-only
     * because storage is full (I1).
     */
    function memorySessionAvailable() {
        if (state.mode !== "persistent") return false;
        return state.status === STATUS.UNAVAILABLE || (state.status === STATUS.READ_ONLY && state.memoryFallback === true);
    }

    function unresolvedNotice() {
        for (let i = state.notices.length - 1; i >= 0; i--) {
            const n = state.notices[i];
            if (n.code === "incomplete-save" && n.resolved === false) return n;
        }
        return null;
    }

    /** A load found an unfinished save it could not recover (its journal is still unresolved). */
    function unresolvedSave() {
        return state.mode === "persistent" &&
            (state.status === STATUS.READ_ONLY || state.status === STATUS.UNAVAILABLE) &&
            state.recovery?.source === "hearts" &&
            unresolvedNotice() !== null;
    }

    function finish(status) {
        state.status = status;
        return snapshot();
    }

    // ---- Reading ---------------------------------------------------------------

    function readBooks() {
        const got = safeGet(storage, KEYS.BOOKS);
        if (!got.ok) return { kind: "error", error: got.error };
        if (got.value === null) return { kind: "missing", raw: null };
        let parsed;
        try {
            parsed = JSON.parse(got.value);
        } catch {
            return { kind: "damaged", raw: got.value };
        }
        const shape = detectSourceShape(parsed);
        if (shape === "newer-version") return { kind: "newer", raw: got.value };
        if (shape !== "v2-envelope") return { kind: "damaged", raw: got.value };
        const result = normalizeLibrary(parsed, { now: now(), generateId });
        const split = splitEnvelope(result.library);
        const { revision, heartTx } = split;
        const library = result.report.issues.length > 0 ? markRegeneratedIds(split.library, parsed.books) : split.library;
        return {
            kind: "v2",
            raw: got.value,
            library,
            revision,
            heartTx,
            issues: result.report.issues,
            repaired: result.report.issues.length > 0
        };
    }

    function readHearts() {
        const got = safeGet(storage, KEYS.HEARTS);
        if (!got.ok) return { kind: "error", error: got.error };
        if (got.value === null) return { kind: "missing", raw: null };
        let parsed;
        try {
            parsed = JSON.parse(got.value);
        } catch {
            return { kind: "damaged", raw: got.value };
        }
        if (!isPlainObject(parsed)) return { kind: "damaged", raw: got.value };
        if (isNewerHeartsRecord(parsed)) return { kind: "newer", raw: got.value };
        const { record, issues } = normalizeHeartsRecord(parsed);
        return { kind: "v1", raw: got.value, record, issues };
    }

    // ---- Writing helpers -------------------------------------------------------

    /** A key that does not exist yet: timestamp plus random suffix, re-rolled on collision. */
    function uniqueKey(prefix) {
        for (let attempt = 0; attempt < 20; attempt++) {
            const suffix = generateId().replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
            const key = `${prefix}${toTimestamp(now())}.${suffix}`;
            const existing = safeGet(storage, key);
            if (!existing.ok) return existing;
            if (existing.value === null) return { ok: true, key };
        }
        return { ok: false, error: "failed" };
    }

    /** Writes a new backup; never overwrites an existing key. */
    function writeNewBackup(prefix, raw) {
        const target = uniqueKey(prefix);
        if (!target.ok) return target;
        const written = put(target.key, raw);
        return written.ok ? { ok: true, key: target.key } : written;
    }

    function ensureLegacyBackup(raw) {
        const existing = safeGet(storage, KEYS.LEGACY_BACKUP);
        if (!existing.ok) return existing;
        if (existing.value === null) {
            const written = put(KEYS.LEGACY_BACKUP, raw);
            return written.ok ? { ok: true, key: KEYS.LEGACY_BACKUP } : written;
        }
        if (existing.value === raw) return { ok: true, key: KEYS.LEGACY_BACKUP, existed: true };
        return writeNewBackup(KEY_PREFIXES.LEGACY_BACKUP_EXTRA, raw);
    }

    /** @returns the safeSet result plus `text`, the exact text written */
    function writeBooks(library, revision, heartTx) {
        const text = envelopeText(library, { revision, savedAt: toTimestamp(now()), heartTx });
        return { ...put(KEYS.BOOKS, text), text };
    }

    function writeHearts(record) {
        const text = JSON.stringify(record);
        return { ...put(KEYS.HEARTS, text), text };
    }

    /**
     * True only if this tab still holds the lock and both primary keys hold
     * exactly the expected text. Checked immediately before each write.
     */
    function unchangedSince(lock, expected) {
        if (!lock.stillHeld()) return false;
        const b = safeGet(storage, KEYS.BOOKS);
        const h = safeGet(storage, KEYS.HEARTS);
        return b.ok && h.ok && b.value === expected.books && h.value === expected.hearts;
    }

    function restoreHearts(previousRaw) {
        return previousRaw === null ? del(KEYS.HEARTS) : put(KEYS.HEARTS, previousRaw);
    }

    // Reasons a rollback was skipped because the data may no longer be ours.
    const NOT_OURS = new Set(["lock-lost", "hearts-changed", "books-changed"]);

    /**
     * Puts the previous Heart Jar text back after a failed save, ONLY if that
     * is certainly safe: the Heart Jar holds exactly the record this operation
     * wrote, the lock is still held, and the library is exactly `books`.
     * Otherwise nothing is written.
     * @returns {{ ok: true, restored: boolean }
     *         | { ok: false, reason: string, ours: boolean | null }}
     *   restored: false means this operation's write never landed (nothing to undo).
     *   ours: whether the Heart Jar still holds this operation's record
     *   (null if it could not be read): if so, a heart may be committed
     *   without its library update and the caller must require recovery.
     */
    function rollbackHearts(lock, op, { written, previous, books }) {
        hooks.beforeCheck?.({ op, step: "rollback" });
        const h = safeGet(storage, KEYS.HEARTS);
        if (!h.ok) return { ok: false, reason: h.error, ours: null };
        if (h.value === previous) return { ok: true, restored: false };
        if (h.value !== written) return { ok: false, reason: "hearts-changed", ours: false };
        if (!lock.stillHeld()) return { ok: false, reason: "lock-lost", ours: true };
        const b = safeGet(storage, KEYS.BOOKS);
        if (!b.ok) return { ok: false, reason: b.error, ours: true };
        if (b.value !== books) return { ok: false, reason: "books-changed", ours: true };
        const restored = restoreHearts(previous);
        return restored.ok ? { ok: true, restored: true } : { ok: false, reason: restored.error, ours: true };
    }

    // ---- Cross-tab lock --------------------------------------------------------

    function readLease() {
        const got = safeGet(storage, KEYS.LEASE);
        if (!got.ok) return { error: got.error };
        if (got.value === null) return { value: null };
        try {
            const value = JSON.parse(got.value);
            return isPlainObject(value) && typeof value.token === "string" && Number.isFinite(value.expires)
                ? { value }
                : { value: null };
        } catch {
            return { value: null }; // a damaged lease is treated as absent
        }
    }

    async function withLease(fn) {
        for (let attempt = 0; attempt <= lease.retries; attempt++) {
            if (attempt > 0) await sleep(lease.retryDelayMs);
            const current = readLease();
            if (current.error) return fn({ ok: false, error: current.error });
            if (current.value && current.value.expires > now().getTime()) continue; // held by someone
            const token = generateId();
            const claim = put(KEYS.LEASE, JSON.stringify({ owner: tabId, token, expires: now().getTime() + lease.ttlMs }));
            if (!claim.ok) {
                if (claim.error === "verify-failed") continue; // someone else claimed at the same moment
                return fn({ ok: false, error: claim.error });
            }
            await sleep(lease.settleMs); // let a competing claim become visible
            const check = readLease();
            if (!check.value || check.value.token !== token) continue;
            const stillHeld = () => {
                const c = readLease();
                return Boolean(c.value) && c.value.token === token && c.value.expires > now().getTime();
            };
            try {
                return await fn({ ok: true, mode: "lease", stillHeld });
            } finally {
                const c = readLease();
                if (c.value && c.value.token === token) del(KEYS.LEASE);
            }
        }
        return fn({ ok: false, error: "busy" });
    }

    function withLock(fn) {
        if (locks) {
            return locks.request(LOCK_NAME, { mode: "exclusive" }, () => fn({ ok: true, mode: "web-locks", stillHeld: () => true }));
        }
        return withLease(fn);
    }

    function lockFailure(lock) {
        if (lock.error === "quota" || lock.error === "unavailable") return { ok: false, error: lock.error };
        return { ok: false, error: "conflict", conflict: { code: lock.error === "busy" ? "busy" : "lock-unavailable" } };
    }

    // ---- Load ------------------------------------------------------------------

    /**
     * Loads (and if needed migrates) the library. Safe to call again at any
     * time, e.g. when another tab changed the data. A memory-only session is
     * never reset by it: its data exists nowhere else.
     * @returns {Promise<object>} a snapshot (see snapshot())
     */
    function load() {
        return enqueue(async () => {
            if (state.mode === "memory") return snapshot();
            state = initialState();
            if (!storage) return finish(STATUS.UNAVAILABLE);
            const access = safeGet(storage, KEYS.BOOKS);
            if (!access.ok) return finish(STATUS.UNAVAILABLE);
            writeBlocked = false;
            quotaHit = false;
            await withLock((lock) => loadLocked(lock));
            if (state.status === STATUS.READY) {
                // Advisory only: "full" is a warning, never a reason to stop
                // saving. A probe refused outright (SecurityError) means
                // storage takes no writes at all.
                const probe = probeWritable(storage, KEY_PREFIXES.PROBE + tabId);
                if (probe === "quota") notice("storage-may-be-full");
                if (probe === "unavailable") writeBlocked = true;
            }
            if (writeBlocked && BLOCKABLE.has(state.status)) {
                // Reads work but writes are refused: data stays viewable, and a
                // memory-only session (D11) can be started from it.
                notice("storage-write-blocked");
                state.status = STATUS.UNAVAILABLE;
            } else if (writeBlocked) {
                // "busy": the load was interrupted before showing anything, so
                // no memory session is offered from its empty view; trying
                // again shows the data (and then offers one).
                notice("storage-write-blocked");
            } else if (quotaHit && state.status === STATUS.READ_ONLY) {
                notice("storage-full");
                state.memoryFallback = true;
            }
            return snapshot();
        });
    }

    function interrupted() {
        // Another tab took over (lease lost) or changed the data while this
        // load was about to write. Nothing more is written; try again.
        state.library = emptyLibrary();
        state.hearts = createHeartsRecord();
        state.recovery = null;
        notice("load-interrupted");
        return finish(STATUS.BUSY);
    }

    function loadLocked(lock) {
        const writable = lock.ok;
        if (!lock.ok) notice("lock-unavailable", { error: lock.error });

        // Both records are read, and both checked for a newer version, before
        // anything at all is written.
        const books = readBooks();
        if (books.kind === "error") return finish(STATUS.UNAVAILABLE);
        const hearts = readHearts();
        if (hearts.kind === "error") return finish(STATUS.UNAVAILABLE);
        if (books.kind === "newer" || hearts.kind === "newer") return finish(STATUS.NEWER_VERSION);
        if (books.kind === "missing") {
            if (writable) return migrate(lock);
            // The lease could not even be written: storage refuses writes or
            // is full, so waiting will not help. Show what a first start would
            // show (read-only) instead of an empty "busy" page.
            if (lock.error === "quota" || lock.error === "unavailable") return previewFirstStart(lock.error);
            return finish(STATUS.BUSY);
        }
        if (books.kind === "damaged") return enterRecovery("books", books.raw, writable);

        let { library, revision, heartTx } = books;
        const expected = { books: books.raw, hearts: hearts.raw };

        // D8: snapshot the raw data before persisting an automatic repair.
        if (books.repaired) {
            if (!writable) {
                notice("repair-pending");
                return repairPendingReadOnly(library, hearts, revision, heartTx);
            } else {
                if (!unchangedSince(lock, expected)) return interrupted();
                const snap = writeNewBackup(KEY_PREFIXES.PRE_REPAIR, books.raw);
                if (snap.ok && !unchangedSince(lock, expected)) return interrupted();
                const saved = snap.ok ? writeBooks(library, revision + 1, heartTx) : snap;
                if (saved.ok) {
                    revision += 1;
                    expected.books = saved.text;
                    notice("repaired", { snapshot: snap.key, issues: books.issues.length });
                } else {
                    // The repair (and any IDs it generated) exists only in
                    // memory: nothing else may be written, and no save can be
                    // applied to it. Show it read-only; a reload retries.
                    notice("repair-not-saved", { error: saved.error });
                    return repairPendingReadOnly(library, hearts, revision, heartTx);
                }
            }
        }

        let record;
        if (hearts.kind === "missing" || hearts.kind === "damaged") {
            // D3: keep the damaged copy, rebuild conservatively, no retroactive hearts.
            if (hearts.kind === "damaged") {
                const quarantine = writable ? writeNewBackup(KEY_PREFIXES.CORRUPT_HEARTS, hearts.raw) : { ok: false, error: "lock-unavailable" };
                if (!quarantine.ok) {
                    state.library = library;
                    state.hearts = rebuildHearts(library);
                    state.revision = revision;
                    state.heartTx = heartTx;
                    state.recovery = { source: "hearts", raw: hearts.raw, quarantineKey: null, error: quarantine.error };
                    notice("hearts-damaged-not-preserved", { error: quarantine.error });
                    return finish(STATUS.READ_ONLY);
                }
                notice("hearts-damaged", { quarantineKey: quarantine.key });
            }
            record = rebuildHearts(library);
            if (hearts.kind === "damaged" || library.books.length > 0) {
                notice("hearts-rebuilt", { markedIneligible: Object.keys(record.ineligible).length });
            }
            if (writable) {
                if (!unchangedSince(lock, expected)) return interrupted();
                const saved = writeHearts(record);
                if (saved.ok) expected.hearts = saved.text;
                else notice("hearts-not-saved", { error: saved.error });
            }
        } else {
            record = hearts.record;
        }

        // Save journal: a Heart Jar save whose matching books save never landed.
        if (record.tx && record.tx.id !== heartTx) {
            const tx = record.tx;
            const replay = applyJournal(library, tx);
            const titles = tx.awarded.map((id) => replay.library.books.find((b) => b.id === id)?.title ?? null);
            const report = { txId: tx.id, awarded: tx.awarded.slice(), titles };
            const unresolved = (detail) => {
                // Recovery could not complete: nothing may be saved over it
                // until it does (D5). The view includes what the journal would
                // restore (`pending`), so nothing looks lost and nothing is
                // re-added by hand.
                notice("incomplete-save", { ...report, restored: [], pending: replay.restored.slice(), resolved: false, ...detail });
                state.library = replay.library;
                state.hearts = syncIneligible({ library: replay.library, hearts: record });
                state.revision = revision;
                state.heartTx = heartTx;
                state.recovery = { source: "hearts", raw: expected.hearts, quarantineKey: null, error: detail.error ?? null };
                return finish(STATUS.READ_ONLY);
            };
            if (!writable) return unresolved({ error: "lock-unavailable" });
            if (replay.unrestorable.length > 0) return unresolved({ error: "unrestorable", unrestorable: replay.unrestorable });
            if (!unchangedSince(lock, expected)) return interrupted();
            const ack = writeBooks(replay.library, revision + 1, tx.id);
            if (!ack.ok) return unresolved({ error: ack.error });
            revision += 1;
            heartTx = tx.id;
            library = replay.library;
            expected.books = ack.text;
            notice("incomplete-save", { ...report, restored: replay.restored, resolved: true });
        }

        // Copy library marks into the Heart Jar, then recover genuinely missing hearts (D4).
        let synced = syncIneligible({ library, hearts: record });
        const recovered = reconcileHearts({ library, hearts: synced }, now());
        synced = recovered.hearts;
        if (recovered.awarded.length > 0) notice("hearts-recovered", { awarded: recovered.awarded });
        if (writable && heartsDiffer(synced, record)) {
            if (!unchangedSince(lock, expected)) return interrupted();
            const saved = writeHearts(synced);
            if (!saved.ok) notice("hearts-not-saved", { error: saved.error });
        }

        state.library = library;
        state.hearts = synced;
        state.revision = revision;
        state.heartTx = heartTx;

        return finish(writable ? STATUS.READY : STATUS.READ_ONLY);
    }

    /**
     * Read-only view of a first start that cannot write anything: an empty
     * library, or the v1 data as it would be migrated. Nothing is written.
     */
    function previewFirstStart(error) {
        const legacy = safeGet(storage, LEGACY_KEY);
        if (!legacy.ok) return finish(STATUS.UNAVAILABLE);
        notice("save-failed", { stage: "lock", error });
        if (legacy.value === null) return finish(STATUS.READ_ONLY);
        const preview = migrateLegacy(legacy.value, context());
        if (!preview.ok) return enterRecovery("legacy", legacy.value, false, { error: preview.error });
        state.library = { ...preview.library, heartIneligible: { ...preview.hearts.ineligible } };
        state.hearts = preview.hearts;
        state.recovery = { source: "legacy", raw: legacy.value, quarantineKey: null, error };
        return finish(STATUS.READ_ONLY);
    }

    /** Read-only view of a library whose automatic repair could not be saved. */
    function repairPendingReadOnly(library, hearts, revision, heartTx) {
        state.library = library;
        state.hearts = hearts.kind === "v1" ? syncIneligible({ library, hearts: hearts.record }) : rebuildHearts(library);
        state.revision = revision;
        state.heartTx = heartTx;
        return finish(STATUS.READ_ONLY);
    }

    /**
     * What an interrupted save would have added to the library, rebuilt from
     * its journal: new books under their original IDs, library ineligibility
     * marks, unrecognized entries. Anything already present is left alone.
     */
    function applyJournal(library, tx) {
        let books = library.books;
        const restored = [];
        const unrestorable = [];
        for (const entry of tx.books ?? []) {
            if (!entry.created) continue;
            const id = entry.book.id;
            if (books.some((b) => b.id === id)) continue;
            const { book } = normalizeBook(entry.book, { now: now(), generateId, isIdTaken: () => false });
            if (!book || book.id !== id) {
                unrestorable.push(typeof id === "string" ? id : null);
                continue;
            }
            books = [...books, book];
            restored.push(id);
        }
        // The journal is only replayed while the books write it belongs to is
        // missing, so none of its entries can be stored yet: all are appended
        // (identical malformed entries are distinct data and are all kept).
        const unrecognized = [...(library.unrecognized ?? []), ...(tx.unrecognized ?? [])];
        const heartIneligible = { ...(tx.heartIneligible ?? {}), ...(library.heartIneligible ?? {}) };
        return { library: { ...library, books, unrecognized, heartIneligible }, restored, unrestorable };
    }

    /** True if a Heart Jar record's journal holds data that exists nowhere else if unresolved. */
    function journalHoldsData(record) {
        const tx = record?.tx;
        return Boolean(tx) && ((tx.books?.length ?? 0) > 0 || Object.keys(tx.heartIneligible ?? {}).length > 0 || (tx.unrecognized?.length ?? 0) > 0);
    }

    /**
     * Writes the first Heart Jar and library (hearts first), only while the
     * lock is held and neither key changed since it was read.
     *
     * The new Heart Jar keeps every existing award and mark, but gets a new
     * journal entry. If the existing record's journal holds books or marks
     * (possibly from a save that never finished; with the library missing or
     * damaged that cannot be told), its exact text is first copied to a new
     * backup key. If that copy fails, nothing is written, unless the person
     * explicitly accepted overwriting without a copy.
     *
     * `expectedBooks` is the exact library text the caller checked (and, if
     * damaged, preserved) as an allowed thing to replace: null when missing.
     * It is re-checked here before anything is written, so a library that
     * appeared since (a newer version, a healthy library from another tab,
     * different damaged data) is never overwritten.
     * @returns {{ok: boolean, error?: string, stage?: string}}
     */
    function writeInitial(library, heartsRecord, lock, { overwriteWithoutCopy = false, expectedBooks = null } = {}) {
        const source = checkSource(lock, expectedBooks, "initial");
        if (!source.ok) return source;
        const existing = readHearts();
        if (existing.kind === "error") return { ok: false, error: existing.error };
        if (existing.kind === "newer") return { ok: false, error: "newer-version", stage: "source" };
        const expected = { books: expectedBooks, hearts: existing.raw };
        if (existing.kind === "v1" && journalHoldsData(existing.record)) {
            const copy = writeNewBackup(KEY_PREFIXES.HEARTS_BACKUP, existing.raw);
            if (copy.ok) notice("journal-preserved", { key: copy.key, txId: existing.record.tx.id });
            else if (overwriteWithoutCopy !== true) return { ok: false, error: "journal-copy-not-saved", detail: copy.error, stage: "journal" };
        }
        let base = heartsRecord;
        if (existing.kind === "v1") {
            base = mergeHeartRecords(existing.record, heartsRecord);
        } else if (existing.kind === "damaged") {
            const quarantine = writeNewBackup(KEY_PREFIXES.CORRUPT_HEARTS, existing.raw);
            if (!quarantine.ok) return { ok: false, error: quarantine.error, stage: "quarantine" };
            notice("hearts-damaged", { quarantineKey: quarantine.key });
        }
        const txId = generateId();
        const nextHearts = { ...base, tx: { id: txId, awarded: [], at: toTimestamp(now()) } };
        hooks.beforeCheck?.({ op: "initial", step: "hearts" });
        if (!unchangedSince(lock, expected)) return { ok: false, error: "conflict", stage: "guard" };
        const heartsSaved = writeHearts(nextHearts);
        if (!heartsSaved.ok) {
            if (heartsSaved.stage === "verify") {
                const undo = rollbackHearts(lock, "initial", { written: heartsSaved.text, previous: existing.raw, books: expectedBooks });
                if (!undo.ok && NOT_OURS.has(undo.reason)) return { ok: false, error: "conflict", stage: "guard", detail: undo.reason };
            }
            return { ok: false, error: heartsSaved.error, stage: "hearts" };
        }
        // The Heart Jar written above holds no new awards, so stopping here
        // (or a failed rollback below) gains or loses nothing.
        hooks.beforeCheck?.({ op: "initial", step: "books" });
        if (!unchangedSince(lock, { books: expected.books, hearts: heartsSaved.text })) {
            return { ok: false, error: "conflict", stage: "guard" };
        }
        const booksSaved = writeBooks(library, 1, txId);
        if (!booksSaved.ok) {
            // The Heart Jar record written above adds no award (it merges the
            // existing record), so leaving it in place when a rollback is
            // unsafe gains or loses nothing; the next load replaces or acks it.
            const undo = rollbackHearts(lock, "initial", { written: heartsSaved.text, previous: existing.raw, books: expectedBooks });
            if (!undo.ok && NOT_OURS.has(undo.reason)) return { ok: false, error: "conflict", stage: "guard", detail: undo.reason };
            return { ok: false, error: booksSaved.error, stage: "books" };
        }
        state.library = library;
        state.hearts = nextHearts;
        state.revision = 1;
        state.heartTx = txId;
        return { ok: true };
    }

    /**
     * Confirms, inside the lock, that the library is still exactly the text
     * the operation is allowed to replace (`expectedBooks`; null = missing)
     * and that neither record comes from a newer version.
     * @returns {{ok: true} | {ok: false, error: string, stage: "source" | "guard"}}
     */
    function checkSource(lock, expectedBooks, op) {
        hooks.beforeCheck?.({ op, step: "source" });
        if (!lock.stillHeld()) return { ok: false, error: "conflict", stage: "guard" };
        const books = readBooks();
        if (books.kind === "error") return { ok: false, error: books.error, stage: "source" };
        if (books.kind === "newer") return { ok: false, error: "newer-version", stage: "source" };
        if (books.kind === "v2" || books.raw !== expectedBooks) return { ok: false, error: "state-changed", stage: "source" };
        const hearts = readHearts();
        if (hearts.kind === "newer") return { ok: false, error: "newer-version", stage: "source" };
        return { ok: true };
    }

    function migrate(lock) {
        const ctx = context();
        const at = toTimestamp(ctx.now);
        const legacy = safeGet(storage, LEGACY_KEY);
        if (!legacy.ok) return finish(STATUS.UNAVAILABLE);

        if (legacy.value === null) {
            // D1: a brand-new start writes an empty library immediately.
            const written = writeInitial(emptyLibrary({ from: null, at }), createHeartsRecord(), lock, { expectedBooks: null });
            if (written.error === "newer-version") return finish(STATUS.NEWER_VERSION);
            if (written.stage === "guard" || written.stage === "source") return interrupted();
            if (!written.ok) {
                notice("save-failed", { stage: written.stage, error: written.error });
                return finish(STATUS.READ_ONLY);
            }
            notice("fresh-start");
            return finish(STATUS.READY);
        }
        return migrateFrom(legacy.value, ctx, lock);
    }

    /**
     * @param {object} [options]
     * @param {string|null} [options.expectedBooks]  library text allowed to be replaced (null = missing)
     * @param {boolean} [options.overwriteWithoutCopy]
     * @param {boolean} [options.abortable]  (restoreFromLegacy) if the source
     *   changed or the journal could not be copied, return { aborted } instead
     *   of finishing, so the caller can stay in recovery
     */
    function migrateFrom(raw, ctx, lock, { expectedBooks = null, overwriteWithoutCopy = false, abortable = false } = {}) {
        // Nothing (not even the raw backup) is written unless the library is
        // still the state this migration may replace.
        const source = checkSource(lock, expectedBooks, "migrate");
        if (!source.ok) {
            if (abortable) return { aborted: source };
            return source.error === "newer-version" ? finish(STATUS.NEWER_VERSION) : interrupted();
        }
        // D2: the raw backup must exist before anything is migrated.
        const backup = ensureLegacyBackup(raw);
        if (!backup.ok) {
            const preview = migrateLegacy(raw, ctx);
            if (preview.ok && preview.library) {
                state.library = { ...preview.library, heartIneligible: { ...preview.hearts.ineligible } };
                state.hearts = preview.hearts;
            }
            state.recovery = { source: "legacy", raw, quarantineKey: null, error: backup.error };
            notice("legacy-backup-failed", { error: backup.error });
            return finish(STATUS.READ_ONLY);
        }
        if (!backup.existed) notice("legacy-backed-up", { key: backup.key });

        const result = migrateLegacy(raw, ctx);
        if (!result.ok) return enterRecovery("legacy", raw, true, { error: result.error });

        const library = { ...result.library, heartIneligible: { ...result.hearts.ineligible } };
        const written = writeInitial(library, result.hearts, lock, { expectedBooks, overwriteWithoutCopy });
        if (abortable && (written.stage === "source" || written.stage === "guard" || written.stage === "journal")) return { aborted: written };
        if (written.error === "newer-version") return finish(STATUS.NEWER_VERSION);
        if (written.stage === "guard" || written.stage === "source") return interrupted();
        if (!written.ok) {
            state.library = library;
            state.hearts = result.hearts;
            state.recovery = { source: "legacy", raw, quarantineKey: null, error: written.error };
            notice("save-failed", { stage: written.stage, error: written.error });
            return finish(STATUS.READ_ONLY);
        }
        if (result.action === "skipped-starter") notice("skipped-starter", { variant: result.variant });
        else notice("migrated", { books: library.books.length, unrecognized: library.unrecognized.length });
        return finish(STATUS.READY);
    }

    function enterRecovery(source, raw, writable, extra = {}) {
        let quarantineKey = null;
        if (source === "books" && writable) {
            const quarantine = writeNewBackup(KEY_PREFIXES.CORRUPT_BOOKS, raw);
            if (quarantine.ok) quarantineKey = quarantine.key;
            else notice("quarantine-failed", { error: quarantine.error });
        }
        state.library = emptyLibrary();
        state.hearts = createHeartsRecord();
        state.recovery = { source, raw, quarantineKey, ...extra };
        notice("damaged-data", { source, quarantineKey });
        return finish(STATUS.RECOVERY);
    }

    // ---- Commit ----------------------------------------------------------------

    /**
     * Applies a library.js operation to the latest stored state and saves it.
     * @returns {Promise<object>} { ok: true, changed, awarded, ... } or
     *   { ok: false, error: "conflict" | "invalid" | "quota" | "unavailable" |
     *     "verify-failed" | "failed" | "reload-required" | <status>, ... }
     *   `incomplete: true` means the heart was kept but the book save failed.
     */
    function commit(operation) {
        if (typeof operation !== "function") throw new TypeError("commit needs an operation from library.js");
        return enqueue(async () => {
            if (state.mode === "memory") return commitInMemory(operation);
            if (state.status !== STATUS.READY) return { ok: false, error: state.status };
            return saving(() => withLock((lock) => commitLocked(operation, lock)));
        });
    }

    /** Runs a save, then applies the "storage refuses writes" rule (D11) to its outcome. */
    async function saving(run) {
        writeBlocked = false;
        const result = await run();
        if (writeBlocked) {
            // Storage refuses writes (not full): offer a memory-only session.
            notice("storage-write-blocked");
            // But not if this save already required a reload (e.g. its
            // Heart Jar record is stored and its rollback was refused): a
            // book may exist only in the journal, so the store stays
            // read-only. The reload recovers it, or, if writes are still
            // refused, shows it (pending) and then offers the memory session.
            if (state.status === STATUS.READY) state.status = STATUS.UNAVAILABLE;
        }
        return result;
    }

    /**
     * Import: replaces the whole library with a backup file's (a full
     * restore, never a merge). The file is checked completely first (see
     * restore.js); if it is refused, nothing is written. Then it is saved
     * through the same path as every commit (the cross-tab lock, the checks
     * immediately before each write, the Heart Jar journal and its safe
     * rollback), with two additions inside the lock, before anything is
     * replaced:
     *   - the library must still be the version Lily saw (`expectedRevision`,
     *     from the snapshot the preview was built on), or nothing is written;
     *   - the current library and Heart Jar are first saved as a new
     *     timestamped backup (an importable backup file). If that copy cannot
     *     be saved, nothing is replaced.
     * Hearts are permanent: every heart in the backup or the current Heart Jar
     * is kept. Not available in a memory-only session or a read-only library.
     * @param {string} text  the backup file's contents
     * @returns {Promise<object>} commit's result plus `safetyBackupKey`, or
     *   { ok: false, error: "invalid-backup", backupError, problems }
     *   { ok: false, error: "safety-backup-failed", detail }
     *   { ok: false, error: "conflict", conflict: { code: "library-changed" } }
     */
    function restoreBackup(text, { confirmed = false, expectedRevision = null } = {}) {
        return enqueue(async () => {
            if (confirmed !== true) return { ok: false, error: "confirmation-required" };
            if (state.mode === "memory") return { ok: false, error: "memory-session" };
            if (state.status !== STATUS.READY) return { ok: false, error: state.status };
            const parsed = parseBackup(text, { now: now() });
            if (!parsed.ok) return { ok: false, error: "invalid-backup", backupError: parsed.error, problems: parsed.problems };
            return saving(() => withLock((lock) => commitLocked(restoreLibrary(parsed.backup), lock, { safetyBackup: true, expectedRevision })));
        });
    }

    function adopt(books, heartsRecord) {
        state.library = books.library;
        state.hearts = syncIneligible({ library: books.library, hearts: heartsRecord });
        state.revision = books.revision;
        state.heartTx = books.heartTx;
    }

    /**
     * @param {object} [options]  (import only)
     * @param {boolean} [options.safetyBackup]  first save the current data as a backup; refuse if that fails
     * @param {number|null} [options.expectedRevision]  refuse unless the stored library is this revision
     */
    async function commitLocked(operation, lock, options = {}) {
        if (!lock.ok) return lockFailure(lock);
        const books = readBooks();
        const hearts = readHearts();
        if (books.kind !== "v2" || hearts.kind !== "v1") {
            return { ok: false, error: "reload-required", detail: { books: books.kind, hearts: hearts.kind } };
        }
        // An unresolved journal entry (an earlier save whose books write
        // never landed) must be recovered by a load before anything else is
        // saved; applying an operation now would overwrite what it restores.
        if (hearts.record.tx && hearts.record.tx.id !== books.heartTx) {
            state.status = STATUS.READ_ONLY;
            notice("reload-required", { reason: "unresolved-save", txId: hearts.record.tx.id });
            return { ok: false, error: "reload-required", detail: { code: "unresolved-save", txId: hearts.record.tx.id } };
        }
        if (Number.isInteger(options.expectedRevision) && books.revision !== options.expectedRevision) {
            // Another tab saved since Lily saw the import preview: nothing is
            // replaced; she sees the latest library and confirms again.
            adopt(books, hearts.record);
            return { ok: false, error: "conflict", conflict: { code: "library-changed" } };
        }
        if (hooks.afterRead) await hooks.afterRead({ tabId });

        const ctx = context();
        const current = { library: books.library, hearts: syncIneligible({ library: books.library, hearts: hearts.record }) };
        const result = operation(current, ctx);
        if (result.conflict) {
            adopt(books, hearts.record);
            return { ok: false, error: "conflict", conflict: result.conflict };
        }
        if (result.errors) return { ok: false, error: "invalid", errors: result.errors };

        const heartsChanged = heartsDiffer(result.hearts, hearts.record);
        if (!result.changed && !heartsChanged && !books.repaired) {
            adopt(books, hearts.record);
            return { ok: true, changed: false, awarded: [], report: result.report };
        }

        // Last checks immediately before writing: still holding the lock, and
        // nothing changed since this commit read the data. If either cannot be
        // confirmed, refuse rather than risk overwriting another tab's work.
        if (!lock.stillHeld()) return { ok: false, error: "conflict", conflict: { code: "lock-lost" } };
        const recheckBooks = safeGet(storage, KEYS.BOOKS);
        const recheckHearts = safeGet(storage, KEYS.HEARTS);
        if (!recheckBooks.ok || !recheckHearts.ok) return { ok: false, error: recheckBooks.error ?? recheckHearts.error };
        if (recheckBooks.value !== books.raw || recheckHearts.value !== hearts.raw) {
            return { ok: false, error: "conflict", conflict: { code: "changed-during-save" } };
        }
        const notices = [];
        if (books.repaired) {
            const snap = writeNewBackup(KEY_PREFIXES.PRE_REPAIR, books.raw);
            if (!snap.ok) return { ok: false, error: snap.error, stage: "snapshot" };
            notices.push({ code: "repaired", snapshot: snap.key });
        }
        if (options.safetyBackup) {
            // The current library and Heart Jar, as an importable backup file,
            // in a new key (never overwriting anything). No copy, no import.
            const copy = writeNewBackup(KEY_PREFIXES.PRE_RESTORE, exportFile(current, ctx.now).text);
            if (!copy.ok) return { ok: false, error: "safety-backup-failed", detail: copy.error, notices };
            notices.push({ code: "restore-safety-backup", key: copy.key });
            return { ...persist({ books, hearts, result, heartsChanged, ctx, notices, lock }), safetyBackupKey: copy.key };
        }
        return persist({ books, hearts, result, heartsChanged, ctx, notices, lock });
    }

    /** Why a pre-write check failed, or null if it passed (lock held, both keys as expected). */
    function writeCheck(lock, expected, step) {
        hooks.beforeCheck?.({ op: "commit", step });
        if (!lock.stillHeld()) return "lock-lost";
        return unchangedSince(lock, expected) ? null : "changed-during-save";
    }

    function persist({ books, hearts, result, heartsChanged, ctx, notices, lock }) {
        const at = toTimestamp(ctx.now);
        const awarded = result.awarded ?? [];
        let nextHearts = result.hearts;
        let heartTx = books.heartTx;
        const expected = { books: books.raw, hearts: hearts.raw };

        if (heartsChanged) {
            const txId = generateId();
            nextHearts = { ...result.hearts, tx: { id: txId, awarded: [...awarded], at, ...journalFor(books.library, result.library, awarded) } };
            // Immediately before the Heart Jar write: if the lock or the data
            // changed, stop with neither key written.
            const failed = writeCheck(lock, expected, "hearts");
            if (failed) return { ok: false, error: "conflict", conflict: { code: failed }, notices };
            const saved = writeHearts(nextHearts);
            if (!saved.ok) {
                if (saved.stage === "verify") {
                    // The read-back differed: undo only if the record there is ours.
                    const undo = rollbackHearts(lock, "commit", { written: saved.text, previous: hearts.raw, books: books.raw });
                    if (!undo.ok) return unsafeRollback(undo, nextHearts, awarded, saved.error, "hearts", notices);
                }
                return { ok: false, error: saved.error, stage: "hearts", notices };
            }
            heartTx = txId;
            expected.hearts = saved.text;
        }

        // Immediately before the library write. If the check fails after the
        // Heart Jar was written, the library is NOT written and the Heart Jar
        // is NOT rolled back (this tab may no longer own the data): the
        // journal stays, this tab stops saving, and the next load recovers it
        // (restoring the journaled books; the heart is never duplicated).
        const failed = writeCheck(lock, expected, "books");
        if (failed) {
            if (!heartsChanged) return { ok: false, error: "conflict", conflict: { code: failed }, notices };
            holdForRecovery(nextHearts);
            return { ok: false, error: "conflict", conflict: { code: failed }, incomplete: true, txId: heartTx, awarded, notices };
        }

        const revision = books.revision + 1;
        const saved = put(KEYS.BOOKS, envelopeText(result.library, { revision, savedAt: at, heartTx }));
        if (!saved.ok) {
            if (saved.stage === "verify" && typeof saved.found === "string" && saved.found !== books.raw) {
                // Another writer's data is in place now. Leave it untouched;
                // the save journal lets the next load report any kept heart.
                if (heartsChanged) holdForRecovery(nextHearts);
                return { ok: false, error: "conflict", conflict: { code: "overlap-detected" }, incomplete: heartsChanged, awarded: heartsChanged ? awarded : [], notices };
            }
            if (heartsChanged) {
                const undo = rollbackHearts(lock, "commit", { written: expected.hearts, previous: hearts.raw, books: books.raw });
                if (!undo.ok) return unsafeRollback(undo, nextHearts, awarded, saved.error, "books", notices);
            }
            return { ok: false, error: saved.error, stage: "books", notices };
        }

        state.library = result.library;
        state.hearts = nextHearts;
        state.revision = revision;
        state.heartTx = heartTx;
        return { ok: true, changed: true, awarded, revision, bookId: result.bookId, report: result.report, notices };
    }

    /**
     * The journal for a save that changes the Heart Jar: everything the books
     * write adds, so it can be restored if that write never lands.
     */
    function journalFor(before, after, awarded) {
        const previousIds = new Set(before.books.map((b) => b.id));
        const books = after.books
            .filter((book) => !previousIds.has(book.id))
            .map((book) => ({ book, created: true }));
        for (const id of awarded) {
            const book = after.books.find((b) => b.id === id);
            if (book && previousIds.has(id)) books.push({ book, created: false });
        }
        const journal = { books };
        const beforeMarks = before.heartIneligible ?? {};
        const marks = Object.fromEntries(
            Object.entries(after.heartIneligible ?? {}).filter(([id]) => !Object.prototype.hasOwnProperty.call(beforeMarks, id))
        );
        if (Object.keys(marks).length > 0) journal.heartIneligible = marks;
        const beforeCount = (before.unrecognized ?? []).length;
        const added = (after.unrecognized ?? []).slice(beforeCount);
        if (added.length > 0) journal.unrecognized = added;
        return journal;
    }

    // After an incomplete save this tab stops saving until a reload has
    // recovered it (the same rule applies to every tab via the journal check).
    function holdForRecovery(nextHearts) {
        state.hearts = nextHearts;
        state.status = STATUS.READ_ONLY;
        notice("reload-required", { reason: "incomplete-save", txId: nextHearts.tx.id });
    }

    /**
     * A failed save whose rollback was skipped or failed. Nothing more is
     * written either way.
     *   - This save's Heart Jar record is (or may be) still in place: a heart
     *     may be committed without its library update. D5: keep it, stop
     *     saving; the next load recovers it from the journal.
     *   - Another writer's record is there: this save did not land and the
     *     other record is left untouched. Stop saving until a reload shows
     *     the current data.
     */
    function unsafeRollback(undo, nextHearts, awarded, error, stage, notices) {
        if (undo.ours !== false) {
            holdForRecovery(nextHearts);
            return { ok: false, error, stage, incomplete: true, txId: nextHearts.tx.id, awarded, rollback: undo.reason, notices };
        }
        state.status = STATUS.READ_ONLY;
        notice("reload-required", { reason: "changed-during-save" });
        return { ok: false, error: "conflict", conflict: { code: "overlap-detected" }, stage, rollback: undo.reason, notices };
    }

    function commitInMemory(operation) {
        const result = operation({ library: state.library, hearts: state.hearts }, context());
        if (result.conflict) return { ok: false, error: "conflict", conflict: result.conflict };
        if (result.errors) return { ok: false, error: "invalid", errors: result.errors };
        if (result.changed || heartsDiffer(result.hearts, state.hearts)) {
            state.library = result.library;
            state.hearts = result.hearts;
        }
        return { ok: true, changed: Boolean(result.changed), awarded: result.awarded ?? [], bookId: result.bookId, report: result.report, memoryOnly: true };
    }

    // ---- Recovery, backups, sessions ---------------------------------------------

    /** Ends recovery with an empty library. The damaged copy is kept. */
    function startFresh({ confirmed = false, overwriteWithoutCopy = false } = {}) {
        return enqueue(async () => {
            if (confirmed !== true) return { ok: false, error: "confirmation-required" };
            if (state.mode === "memory") return { ok: false, error: "memory-session" };
            if (state.status !== STATUS.RECOVERY) return { ok: false, error: "not-in-recovery" };
            return withLock((lock) => {
                if (!lock.ok) return lockFailure(lock);
                const newer = refuseIfNewer();
                if (newer) return newer;
                const kept = keepDamagedPrimary(overwriteWithoutCopy);
                if (!kept.ok) return kept;
                const previousNotices = state.notices;
                state.notices = [];
                const written = writeInitial(emptyLibrary({ from: "start-fresh", at: toTimestamp(now()) }), createHeartsRecord(), lock, { overwriteWithoutCopy, expectedBooks: kept.raw });
                if (!written.ok) {
                    state.notices = previousNotices; // nothing was replaced: still in recovery
                    return { ok: false, error: written.error, stage: written.stage, detail: written.detail };
                }
                return { ok: true, state: loadLocked(lock) }; // notices include "journal-preserved", if any
            });
        });
    }

    /** Re-runs the v1 migration from `books` (or its backup), replacing damaged v2 data. */
    function restoreFromLegacy({ confirmed = false, overwriteWithoutCopy = false } = {}) {
        return enqueue(async () => {
            if (confirmed !== true) return { ok: false, error: "confirmation-required" };
            // Only to get out of recovery: never in a memory-only session (its
            // data exists nowhere else) and never over newer-version data.
            if (state.mode === "memory") return { ok: false, error: "memory-session" };
            if (state.status === STATUS.READY) return { ok: false, error: "library-is-healthy" };
            if (state.status !== STATUS.RECOVERY) return { ok: false, error: "not-in-recovery" };
            return withLock((lock) => {
                if (!lock.ok) return lockFailure(lock);
                const newer = refuseIfNewer();
                if (newer) return newer;
                const legacy = safeGet(storage, LEGACY_KEY);
                const backup = safeGet(storage, KEYS.LEGACY_BACKUP);
                if (!legacy.ok || !backup.ok) return { ok: false, error: "unavailable" };
                const raw = legacy.value ?? backup.value;
                if (raw === null) return { ok: false, error: "no-legacy-data" };
                const books = readBooks();
                if (books.kind === "v2") return { ok: false, error: "library-is-healthy" };
                const kept = keepDamagedPrimary(overwriteWithoutCopy);
                if (!kept.ok) return kept;
                const previous = state;
                state = initialState();
                const result = migrateFrom(raw, context(), lock, { overwriteWithoutCopy, expectedBooks: kept.raw, abortable: true });
                if (result.aborted) {
                    // Nothing was replaced: stay in recovery as before.
                    state = previous;
                    return { ok: false, error: result.aborted.error, stage: result.aborted.stage, detail: result.aborted.detail };
                }
                return { ok: result.status === STATUS.READY, state: result };
            });
        });
    }

    /** A refusal if either stored record now comes from a newer version (checked before any write). */
    function refuseIfNewer() {
        const books = readBooks();
        const hearts = readHearts();
        if (books.kind === "newer" || hearts.kind === "newer") return { ok: false, error: "newer-version" };
        if (books.kind === "error" || hearts.kind === "error") return { ok: false, error: books.error ?? hearts.error };
        return null;
    }

    // Never overwrite damaged primary data without a preserved copy, unless
    // the person explicitly accepts that (after downloading it).
    function keepDamagedPrimary(overwriteWithoutCopy) {
        const books = readBooks();
        if (books.kind === "newer") return { ok: false, error: "newer-version" };
        if (books.kind === "v2") return { ok: false, error: "state-changed" };
        if (books.kind === "error") return { ok: false, error: books.error };
        if (books.kind !== "damaged") return { ok: true, raw: null };
        if (state.recovery?.raw === books.raw && state.recovery.quarantineKey) return { ok: true, raw: books.raw };
        const quarantine = writeNewBackup(KEY_PREFIXES.CORRUPT_BOOKS, books.raw);
        if (quarantine.ok || overwriteWithoutCopy === true) return { ok: true, raw: books.raw };
        return { ok: false, error: "damaged-copy-not-saved", detail: quarantine.error };
    }

    /**
     * Stuck-recovery control: gives up on an unfinished save that a load
     * could not recover (for example a journaled book that cannot be
     * restored, or storage too full to restore it). The Heart Jar record,
     * journal included, is first copied to a new backup key; if that copy
     * fails, nothing is written unless the person explicitly accepts it
     * (after downloading the recovery data). Then only the journal entry is
     * removed: hearts already awarded stay (they are permanent, D5), and the
     * library is not written at all.
     */
    function discardUnfinishedSave({ confirmed = false, overwriteWithoutCopy = false } = {}) {
        return enqueue(async () => {
            if (confirmed !== true) return { ok: false, error: "confirmation-required" };
            if (state.mode === "memory") return { ok: false, error: "memory-session" };
            if (!unresolvedSave()) return { ok: false, error: "no-unfinished-save" };
            const seen = state.recovery.raw;
            return withLock((lock) => {
                if (!lock.ok) return lockFailure(lock);
                const books = readBooks();
                const hearts = readHearts();
                if (books.kind === "error" || hearts.kind === "error") return { ok: false, error: books.error ?? hearts.error };
                if (books.kind === "newer" || hearts.kind === "newer") return { ok: false, error: "newer-version" };
                const tx = hearts.kind === "v1" ? hearts.record.tx : null;
                if (books.kind !== "v2" || !tx || tx.id === books.heartTx || hearts.raw !== seen) {
                    return { ok: false, error: "state-changed" };
                }
                const copy = writeNewBackup(KEY_PREFIXES.HEARTS_BACKUP, hearts.raw);
                if (!copy.ok && overwriteWithoutCopy !== true) {
                    return { ok: false, error: "journal-copy-not-saved", detail: copy.error, stage: "journal" };
                }
                const { tx: _discarded, ...withoutJournal } = hearts.record;
                hooks.beforeCheck?.({ op: "discard", step: "hearts" });
                if (!unchangedSince(lock, { books: books.raw, hearts: hearts.raw })) {
                    return { ok: false, error: "conflict", conflict: { code: "changed-during-save" } };
                }
                const saved = writeHearts(withoutJournal);
                if (!saved.ok) {
                    if (saved.stage === "verify") {
                        rollbackHearts(lock, "discard", { written: saved.text, previous: hearts.raw, books: books.raw });
                    }
                    return { ok: false, error: saved.error, stage: "hearts" };
                }
                state = initialState();
                notice("unfinished-save-discarded", {
                    txId: tx.id,
                    backupKey: copy.ok ? copy.key : null,
                    discardedBooks: (tx.books ?? []).filter((entry) => entry.created).length
                });
                return { ok: true, backupKey: copy.ok ? copy.key : null, state: loadLocked(lock) };
            });
        });
    }

    /** D11: an explicitly labeled session that keeps changes in memory only. */
    function startMemorySession() {
        if (!memorySessionAvailable()) return { ok: false, error: "storage-is-available" };
        state.mode = "memory";
        state.status = STATUS.READY;
        notice("memory-only");
        return { ok: true, state: snapshot() };
    }

    /** The raw text behind the current recovery state, as a download. */
    function recoveryDownload() {
        if (!state.recovery?.raw) return null;
        const key = { books: KEYS.BOOKS, hearts: KEYS.HEARTS, legacy: LEGACY_KEY }[state.recovery.source] ?? "data";
        return rawDownloadFile(key, state.recovery.raw, now());
    }

    /** Any stored key of ours (or `books`) as a raw download. */
    function rawDownload(key) {
        if (key !== LEGACY_KEY && !isBackupKey(key) && key !== KEYS.BOOKS && key !== KEYS.HEARTS) return null;
        const got = safeGet(storage, key);
        if (!got.ok || got.value === null) return null;
        return rawDownloadFile(key, got.value, now());
    }

    function listBackups() {
        const listed = listOurKeys(storage);
        if (!listed.ok) return listed;
        return {
            ok: true,
            backups: listed.keys
                .filter(({ key }) => isBackupKey(key))
                .map((entry) => ({ ...entry, deletable: isDeletableBackupKey(entry.key) }))
        };
    }

    /** D10: only timestamped backups and damaged copies, only with confirmation. */
    function deleteBackup(key, { confirmed = false } = {}) {
        return enqueue(async () => {
            if (!isDeletableBackupKey(key)) return { ok: false, error: "protected" };
            if (confirmed !== true) return { ok: false, error: "confirmation-required" };
            return del(key);
        });
    }

    return {
        load,
        refresh: load,
        commit,
        getState: snapshot,
        exportFile: () => exportFile({ library: state.library, hearts: state.hearts }, now()),
        recoveryDownload,
        rawDownload,
        listBackups,
        deleteBackup,
        startFresh,
        restoreFromLegacy,
        discardUnfinishedSave,
        restoreBackup,
        startMemorySession,
        tabId
    };
}
