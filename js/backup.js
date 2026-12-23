// Backup files for download. Pure: builds file names and contents only; the
// click-to-download step lives in browserStorage.js.

import { toTimestamp, todayDateOnly } from "./dates.js";
import { SCHEMA_VERSION } from "./legacy.js";

export const EXPORT_APP = "lilys-library";

const copy = (value) => JSON.parse(JSON.stringify(value));

/**
 * Everything needed for a full restore: all books (with `extra`/`rejected`),
 * unrecognized entries, migration details, heart ineligibility marks and the
 * Heart Jar. Storage-only fields (revision, savedAt, heartTx, the save
 * journal) are left out because they describe this browser, not the data.
 */
export function buildExport({ library, hearts }, now) {
    const { revision, savedAt, heartTx, ...portableLibrary } = library;
    const { tx, ...portableHearts } = hearts;
    return {
        app: EXPORT_APP,
        schemaVersion: SCHEMA_VERSION,
        exportedAt: toTimestamp(now),
        library: copy(portableLibrary),
        hearts: copy(portableHearts)
    };
}

/** The export as a downloadable file, named by Lily's local date. */
export function exportFile(state, now) {
    return {
        filename: `lilys-library-backup-${todayDateOnly(now)}.json`,
        mimeType: "application/json",
        text: JSON.stringify(buildExport(state, now), null, 2)
    };
}

/**
 * Raw stored text (for example damaged data) as a file, byte for byte.
 * Saved as .txt because it may not be valid JSON.
 */
export function rawDownloadFile(key, raw, now) {
    if (typeof raw !== "string") throw new TypeError("rawDownloadFile needs the raw stored text");
    const name = String(key).replace(/^lilysLibrary\./, "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "data";
    const stamp = toTimestamp(now).replace(/[:.]/g, "-");
    return { filename: `lilys-library-${name}-${stamp}.txt`, mimeType: "text/plain", text: raw };
}
