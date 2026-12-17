// Shared test utilities (not a test file: the runner only picks up *.test.js).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createIdGenerator } from "../js/ids.js";

const here = dirname(fileURLToPath(import.meta.url));

/** A fixed migration clock: mid-day UTC, so the local date is the same in the Americas and Europe. */
export const NOW = new Date("2026-12-20T18:00:00.000Z");
export const NOW_ISO = NOW.toISOString();
export const TODAY = "2026-12-20";

/** Deterministic IDs ("id-1", "id-2", ...) through the real generator code path. */
export function counterIds(prefix = "id") {
    let n = 0;
    return createIdGenerator({ crypto: { randomUUID: () => `${prefix}-${++n}` } });
}

export function ctx(overrides = {}) {
    return { now: NOW, generateId: counterIds(), ...overrides };
}

export function fixture(name) {
    return JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
}

export function deepFreeze(value) {
    if (value && typeof value === "object") {
        for (const v of Object.values(value)) deepFreeze(v);
        Object.freeze(value);
    }
    return value;
}

/** A structured copy that is then frozen, to prove functions do not mutate input. */
export function frozenCopy(value) {
    return deepFreeze(JSON.parse(JSON.stringify(value)));
}
