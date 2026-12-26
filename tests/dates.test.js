import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
    parseDateOnly,
    isValidDateOnly,
    repairLegacyDate,
    formatDateOnly,
    todayDateOnly,
    compareDateOnly,
    toTimestamp,
    isValidTimestamp,
    isLeapYear
} from "../js/dates.js";

describe("parseDateOnly / isValidDateOnly", () => {
    test("parses canonical dates", () => {
        assert.deepEqual(parseDateOnly("2026-05-09"), { year: 2026, month: 5, day: 9 });
        assert.equal(isValidDateOnly("2026-12-31"), true);
    });

    test("leap years", () => {
        assert.equal(isValidDateOnly("2024-02-29"), true);
        assert.equal(isValidDateOnly("2000-02-29"), true, "divisible by 400");
        assert.equal(isValidDateOnly("2026-02-29"), false);
        assert.equal(isValidDateOnly("1900-02-29"), false, "divisible by 100 but not 400");
        assert.equal(isLeapYear(2028), true);
    });

    test("rejects impossible and malformed dates", () => {
        for (const bad of ["2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00",
            "2026-5-09", "2026-05-9", "2026-06-024", "26-05-09", "2026/05/09", " 2026-05-09",
            "2026-05-09T00:00", "", "garbage", "0999-01-01"]) {
            assert.equal(parseDateOnly(bad), null, bad);
        }
        for (const notString of [null, undefined, 20260509, {}, ["2026-05-09"]]) {
            assert.equal(isValidDateOnly(notString), false);
        }
    });
});

describe("repairLegacyDate", () => {
    test("repairs every malformed date from starter variant B (git d84d3f8)", () => {
        assert.equal(repairLegacyDate("2026-05-9"), "2026-05-09");
        assert.equal(repairLegacyDate("2026-06-024"), "2026-06-24");
        assert.equal(repairLegacyDate("2026-03-017"), "2026-03-17");
        assert.equal(repairLegacyDate("2026-05-014"), "2026-05-14");
    });

    test("returns canonical dates unchanged", () => {
        assert.equal(repairLegacyDate("2026-07-01"), "2026-07-01");
    });

    test("refuses values that are not real dates", () => {
        for (const bad of ["2026-02-30", "2026-6-031", "2026-13-1", "garbage", "", "2026-05", null, 5]) {
            assert.equal(repairLegacyDate(bad), null, String(bad));
        }
    });
});

describe("formatDateOnly", () => {
    test("formats without shifting the day", () => {
        assert.equal(formatDateOnly("2026-05-09"), "May 9, 2026");
        assert.equal(formatDateOnly("2024-02-29"), "February 29, 2024");
        assert.equal(formatDateOnly("2026-01-01"), "January 1, 2026");
    });

    test("invalid input gives an empty string", () => {
        assert.equal(formatDateOnly("2026-02-30"), "");
        assert.equal(formatDateOnly(""), "");
        assert.equal(formatDateOnly(undefined), "");
    });
});

describe("todayDateOnly / timestamps", () => {
    test("todayDateOnly uses the local calendar day of the given clock", () => {
        const local = new Date(2026, 11, 20, 23, 30); // 11:30 pm local time
        assert.equal(todayDateOnly(local), "2026-12-20");
    });

    test("todayDateOnly requires a valid Date", () => {
        assert.throws(() => todayDateOnly(), TypeError);
        assert.throws(() => todayDateOnly(new Date("nope")), TypeError);
        assert.throws(() => todayDateOnly("2026-12-20"), TypeError);
    });

    test("compareDateOnly", () => {
        assert.equal(compareDateOnly("2026-01-02", "2026-01-10"), -1);
        assert.equal(compareDateOnly("2026-01-10", "2026-01-10"), 0);
        assert.equal(compareDateOnly("2027-01-01", "2026-12-31"), 1);
        assert.throws(() => compareDateOnly("2026-1-1", "2026-01-01"), TypeError);
    });

    test("toTimestamp / isValidTimestamp round-trip ISO 8601 UTC", () => {
        const ts = toTimestamp(new Date(Date.UTC(2026, 11, 20, 18, 4, 11, 532)));
        assert.equal(ts, "2026-12-20T18:04:11.532Z");
        assert.equal(isValidTimestamp(ts), true);
        for (const bad of ["2026-12-20", "2026-12-20T18:04:11Z", "2026-02-30T00:00:00.000Z",
            "yesterday", "", null, 1766253851532]) {
            assert.equal(isValidTimestamp(bad), false, String(bad));
        }
    });
});

describe("time zones (each case runs in a separate Node process with TZ set)", () => {
    const datesUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "js", "dates.js")).href;
    const probe = `
        import { formatDateOnly, todayDateOnly } from ${JSON.stringify(datesUrl)};
        const naive = new Date("2026-05-09").toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
        console.log(JSON.stringify({
            may9: formatDateOnly("2026-05-09"),
            usDstStart: formatDateOnly("2026-03-08"),
            usDstEnd: formatDateOnly("2026-11-01"),
            newYear: formatDateOnly("2027-01-01"),
            leap: formatDateOnly("2024-02-29"),
            today: todayDateOnly(new Date("2026-05-10T03:30:00.000Z")),
            naiveV1: naive
        }));`;

    const zones = {
        "America/Los_Angeles": { today: "2026-05-09", naiveV1: "May 8, 2026" },
        "America/New_York": { today: "2026-05-09", naiveV1: "May 8, 2026" },
        "Pacific/Pago_Pago": { today: "2026-05-09", naiveV1: "May 8, 2026" },
        "UTC": { today: "2026-05-10", naiveV1: "May 9, 2026" },
        "Asia/Kolkata": { today: "2026-05-10", naiveV1: "May 9, 2026" },
        "Pacific/Kiritimati": { today: "2026-05-10", naiveV1: "May 9, 2026" }
    };

    for (const [zone, expected] of Object.entries(zones)) {
        test(zone, () => {
            const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
                env: { ...process.env, TZ: zone },
                encoding: "utf8"
            }));
            // Proves TZ really applied: v1.1's `new Date("YYYY-MM-DD")` shows the old bug in the Americas.
            assert.equal(out.naiveV1, expected.naiveV1, "TZ was not applied to the child process");
            assert.equal(out.may9, "May 9, 2026");
            assert.equal(out.usDstStart, "March 8, 2026");
            assert.equal(out.usDstEnd, "November 1, 2026");
            assert.equal(out.newYear, "January 1, 2027");
            assert.equal(out.leap, "February 29, 2024");
            assert.equal(out.today, expected.today);
        });
    }
});
