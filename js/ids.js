// Stable, unique book IDs.
//
// IDs are random (not positions or title hashes): positions shift on delete
// and titles change on edit. Pure module: the randomness source is injected.

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// These names are special on JavaScript objects. An ID is used as an object
// key in the Heart Jar record, so they must never be valid IDs.
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);

export function isValidId(value) {
    return typeof value === "string" && ID_PATTERN.test(value) && !RESERVED_IDS.has(value);
}

function uuidFromBytes(bytes) {
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Creates an ID generator.
 *
 * Strategy, in order: crypto.randomUUID() (modern browsers on HTTPS or
 * localhost, Node), then a v4 UUID from crypto.getRandomValues() (works
 * without a secure context), then a time + counter + Math.random fallback.
 *
 * @param {object} [deps]
 * @param {object} [deps.crypto]  object with randomUUID and/or getRandomValues
 * @param {() => number} [deps.random]  Math.random-like
 * @param {() => number} [deps.clock]   Date.now-like
 * @param {number} [deps.maxAttempts]
 * @returns {((isTaken?: (id: string) => boolean) => string) & {strategy: string}}
 *   Call it with an `isTaken` check; it re-rolls on collision and throws if it
 *   cannot find a free ID within maxAttempts (only possible with a broken
 *   randomness source).
 */
export function createIdGenerator({
    crypto: cryptoLike = globalThis.crypto,
    random = Math.random,
    clock = Date.now,
    maxAttempts = 100
} = {}) {
    let strategy;
    let next;
    if (cryptoLike && typeof cryptoLike.randomUUID === "function") {
        strategy = "randomUUID";
        next = () => cryptoLike.randomUUID();
    } else if (cryptoLike && typeof cryptoLike.getRandomValues === "function") {
        strategy = "getRandomValues";
        next = () => uuidFromBytes(cryptoLike.getRandomValues(new Uint8Array(16)));
    } else {
        strategy = "fallback";
        let counter = 0;
        next = () => {
            counter += 1;
            const noise = Math.floor(random() * 0x100000000).toString(36);
            return `id-${clock().toString(36)}-${counter.toString(36)}-${noise}`;
        };
    }

    const generateId = (isTaken = () => false) => {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const id = next();
            if (isValidId(id) && !isTaken(id)) return id;
        }
        throw new Error(`Could not generate a unique ID after ${maxAttempts} attempts`);
    };
    generateId.strategy = strategy;
    return generateId;
}
