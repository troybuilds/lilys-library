import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createIdGenerator, isValidId } from "../js/ids.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("isValidId", () => {
    test("accepts UUIDs and simple tokens", () => {
        assert.equal(isValidId("3f6c2a9e-8d1b-4c57-9a0e-2b7d5f1e4c88"), true);
        assert.equal(isValidId("id-1"), true);
        assert.equal(isValidId("A_b-9"), true);
    });

    test("rejects empty, long, non-string and unsafe values", () => {
        for (const bad of ["", "has spaces", "a/b", "x".repeat(65), "<script>", null, undefined, 42, {}, []]) {
            assert.equal(isValidId(bad), false, String(bad));
        }
    });

    test("rejects names that are special on JavaScript objects", () => {
        for (const name of ["__proto__", "constructor", "prototype"]) assert.equal(isValidId(name), false, name);
    });
});

describe("createIdGenerator", () => {
    test("uses crypto.randomUUID when available", () => {
        const gen = createIdGenerator({ crypto: webcrypto });
        assert.equal(gen.strategy, "randomUUID");
        assert.match(gen(), UUID_V4);
    });

    test("falls back to getRandomValues (no secure context)", () => {
        const gen = createIdGenerator({ crypto: { getRandomValues: (a) => webcrypto.getRandomValues(a) } });
        assert.equal(gen.strategy, "getRandomValues");
        const id = gen();
        assert.match(id, UUID_V4);
        assert.equal(isValidId(id), true);
    });

    test("falls back to time + counter + Math.random with no crypto at all", () => {
        const gen = createIdGenerator({ crypto: null, random: () => 0.5, clock: () => 1766253851532 });
        assert.equal(gen.strategy, "fallback");
        const a = gen();
        const b = gen();
        assert.equal(isValidId(a), true);
        assert.notEqual(a, b, "the counter keeps IDs unique even with a constant random source");
    });

    test("default generator produces unique valid IDs", () => {
        const gen = createIdGenerator();
        const ids = new Set();
        for (let i = 0; i < 10000; i++) ids.add(gen());
        assert.equal(ids.size, 10000);
        for (const id of ids) assert.equal(isValidId(id), true);
    });

    test("re-rolls when an ID is already taken", () => {
        const sequence = ["dup", "dup", "fresh"];
        const gen = createIdGenerator({ crypto: { randomUUID: () => sequence.shift() } });
        const taken = new Set(["dup"]);
        assert.equal(gen((id) => taken.has(id)), "fresh");
    });

    test("re-rolls invalid output from the source", () => {
        const sequence = ["__proto__", "not valid!", "ok-1"];
        const gen = createIdGenerator({ crypto: { randomUUID: () => sequence.shift() } });
        assert.equal(gen(), "ok-1");
    });

    test("throws instead of looping forever on a broken source", () => {
        const gen = createIdGenerator({ crypto: { randomUUID: () => "same" }, maxAttempts: 5 });
        assert.throws(() => gen((id) => id === "same"), /unique ID/);
    });
});
