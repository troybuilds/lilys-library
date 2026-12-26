// Every localStorage key the app uses. All of them start with "lilysLibrary."
// except LEGACY_KEY, which belongs to v1.x and is only ever READ.
//
// GitHub Pages serves every project of the account from one origin, so other
// apps may share this storage. Nothing outside the prefix is touched.

export const PREFIX = "lilysLibrary.";

/** The original v1.x key. Never written, never deleted. */
export const LEGACY_KEY = "books";

export const KEYS = Object.freeze({
    BOOKS: "lilysLibrary.books",
    HEARTS: "lilysLibrary.hearts",
    /** The first raw copy of `books`. Never overwritten, never deletable in-app. */
    LEGACY_BACKUP: "lilysLibrary.backup.legacy",
    /** Fallback cross-tab lease, used only when the Web Locks API is missing. */
    LEASE: "lilysLibrary.lease"
});

/** Prefixes of timestamped, collision-resistant keys (see makeUniqueKey in store.js). */
export const KEY_PREFIXES = Object.freeze({
    LEGACY_BACKUP_EXTRA: "lilysLibrary.backup.legacy.",
    PRE_REPAIR: "lilysLibrary.backup.preRepair.",
    CORRUPT_BOOKS: "lilysLibrary.corrupt.books.",
    CORRUPT_HEARTS: "lilysLibrary.corrupt.hearts.",
    /** A Heart Jar record (with a save journal) copied before it is replaced. */
    HEARTS_BACKUP: "lilysLibrary.backup.hearts.",
    /** The whole library (as an importable backup file) saved before an import replaced it. */
    PRE_RESTORE: "lilysLibrary.backup.preRestore.",
    PROBE: "lilysLibrary.probe."
});

/** Name of the Web Locks API lock that serializes saves across tabs. */
export const LOCK_NAME = "lilysLibrary.commit";

export function isOurKey(key) {
    return typeof key === "string" && key.startsWith(PREFIX);
}

/** Backups and damaged copies: the only keys that may be deleted in-app (with confirmation). */
export function isDeletableBackupKey(key) {
    return typeof key === "string" && key !== KEYS.LEGACY_BACKUP && (
        key.startsWith(KEY_PREFIXES.LEGACY_BACKUP_EXTRA) ||
        key.startsWith(KEY_PREFIXES.PRE_REPAIR) ||
        key.startsWith(KEY_PREFIXES.CORRUPT_BOOKS) ||
        key.startsWith(KEY_PREFIXES.CORRUPT_HEARTS) ||
        key.startsWith(KEY_PREFIXES.HEARTS_BACKUP) ||
        key.startsWith(KEY_PREFIXES.PRE_RESTORE)
    );
}

export function isBackupKey(key) {
    return key === KEYS.LEGACY_BACKUP || isDeletableBackupKey(key);
}
