// Test doubles for the storage layer. Not a test file (the runner only picks
// up *.test.js).

/**
 * A Storage-like object backed by a Map, with failure injection.
 *
 * GUARD: any attempt to write or remove the v1 `books` key throws and is
 * recorded in `legacyViolations`, so no test can pass while touching it.
 *
 * Hooks (each may return an Error to throw):
 *   onGet({ key })
 *   onSet({ key, value, storage }): may also return "noop" (pretend success
 *     without storing) or { store: "<other value>" } (store something else)
 *   onRemove({ key })
 */
const instances = [];

/** Fails if ANY MemoryStorage created in this test file saw an attempt on `books`. */
export function assertNoLegacyViolations() {
    const violations = instances.flatMap((storage) => storage.legacyViolations);
    if (violations.length > 0) {
        throw new Error(`The v1 \`books\` key was written or removed ${violations.length} time(s): ${JSON.stringify(violations)}`);
    }
    return instances.length;
}

export class MemoryStorage {
    constructor({ data = {}, quota = Infinity, onGet, onSet, onRemove } = {}) {
        instances.push(this);
        this.map = new Map(Object.entries(data));
        this.quota = quota;
        this.onGet = onGet;
        this.onSet = onSet;
        this.onRemove = onRemove;
        this.log = [];
        this.legacyViolations = [];
    }

    get length() {
        return this.map.size;
    }

    key(index) {
        return [...this.map.keys()][index] ?? null;
    }

    getItem(key) {
        key = String(key);
        const error = this.onGet?.({ key });
        if (error instanceof Error) throw error;
        return this.map.has(key) ? this.map.get(key) : null;
    }

    setItem(key, value) {
        key = String(key);
        value = String(value);
        if (key === "books") {
            this.legacyViolations.push({ op: "set", value });
            throw new Error("TEST GUARD: attempted to write the v1 `books` key");
        }
        const decision = this.onSet?.({ key, value, storage: this });
        if (decision instanceof Error) throw decision;
        if (decision === "noop") {
            this.log.push({ op: "set-noop", key });
            return;
        }
        const stored = decision && typeof decision.store === "string" ? decision.store : value;
        const used = this.usedChars() - (this.map.has(key) ? key.length + this.map.get(key).length : 0);
        if (used + key.length + stored.length > this.quota) throw quotaError();
        this.map.set(key, stored);
        this.log.push({ op: "set", key });
    }

    removeItem(key) {
        key = String(key);
        if (key === "books") {
            this.legacyViolations.push({ op: "remove" });
            throw new Error("TEST GUARD: attempted to remove the v1 `books` key");
        }
        const error = this.onRemove?.({ key });
        if (error instanceof Error) throw error;
        this.map.delete(key);
        this.log.push({ op: "remove", key });
    }

    usedChars() {
        let total = 0;
        for (const [k, v] of this.map) total += k.length + v.length;
        return total;
    }

    /** Keys written (in order), optionally excluding the advisory probe and lease keys. */
    writtenKeys({ includeBookkeeping = false } = {}) {
        return this.log
            .filter((e) => e.op === "set")
            .map((e) => e.key)
            .filter((k) => includeBookkeeping || !(k.startsWith("lilysLibrary.probe.") || k === "lilysLibrary.lease"));
    }

    clearLog() {
        this.log = [];
    }

    snapshot() {
        return Object.fromEntries(this.map);
    }
}

export const quotaError = () => new DOMException("The quota has been exceeded.", "QuotaExceededError");
export const securityError = () => new DOMException("The operation is insecure.", "SecurityError");

/**
 * Behaves like navigator.locks for exclusive locks: callbacks for the same
 * name run one at a time, across every store sharing this instance (i.e.
 * across simulated tabs).
 */
export class FakeLockManager {
    constructor() {
        this.tails = new Map();
        this.active = 0;
        this.maxActive = 0;
    }

    async request(name, options, callback) {
        if (typeof options === "function") callback = options;
        const previous = this.tails.get(name) ?? Promise.resolve();
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        this.tails.set(name, previous.then(() => gate));
        await previous;
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        try {
            return await callback({ name, mode: "exclusive" });
        } finally {
            this.active -= 1;
            release();
        }
    }
}

export function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

/** A clock that advances 1 ms per reading, with manual jumps. */
export function tickingClock(start = "2026-12-20T18:00:00.000Z") {
    let t = Date.parse(start);
    const now = () => new Date(t++);
    now.advance = (ms) => { t += ms; };
    return now;
}

/** Yields to other pending work without real waiting. */
export const instantSleep = () => new Promise((resolve) => setImmediate(resolve));
