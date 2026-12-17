// Smoke test: confirms Node's built-in test runner works in this repo.
// Run with: npm test   (or: node --test "tests/**/*.test.js")
import { test } from "node:test";
import assert from "node:assert/strict";

test("test runner executes", () => {
    assert.equal(1 + 1, 2);
});

test("ES module syntax is supported (package.json type: module)", async () => {
    const { strict } = await import("node:assert");
    assert.equal(typeof strict.deepEqual, "function");
});
